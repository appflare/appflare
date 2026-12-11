import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createClient } from "@appflare/cf-api";
import {
  type CatalogManifest,
  catalogManifestSchema,
  type SandboxInfo,
  sandboxObjectUrl,
} from "@appflare/schema";
import { beforeEach, describe, expect, it } from "vitest";
import { INSTALL_ACCESS_MESSAGES } from "../access/messages";
import { planAppUpdates } from "../auto-update/auto-update";
import { readCandidateRows, updateCandidates } from "../auto-update/cron.server";
import { OFFICIAL_TRUST } from "../catalog/catalogs.server";
import { lookupOf, OFFICIAL_SOURCE } from "../catalog/merged.server";
import { createDb } from "../db/client";
import { createMigrator } from "../db/migrate";
import { migrations } from "../db/migrations/index";
import { SETTING, writeSettings } from "../db/settings";
import type { RemoteRefs } from "../installs/git-refs";
import {
  installAgainBuildRequest,
  readInstallAgain,
  sandboxBuildFiles,
} from "../installs/install-again.server";
import { startSourceBuildInput } from "../installs/source-build-input";
import {
  checkSourceChangesCore,
  discardSourceBuildCore,
  type InstallSourceDeps,
  installSourceBuildCore,
  type ReadRefs,
  type SourceBuildDeps,
  sourceUpdateNeeds,
  startSourceBuildCore,
  updateFromSourceBuildCore,
} from "../installs/source-builds.server";
import { sandboxInfo } from "../sandbox/binding";
import { PINNED_SANDBOX_VERSION, sandboxReleaseProblem } from "../sandbox/release";
import { jobProperties } from "../telemetry/events";
import {
  type ArtifactFixture,
  type ArtifactFixtureOptions,
  baseCatalog,
  buildArtifactFixture,
  type CatalogInput,
} from "../test/artifact-fixture";
import { ACC, fakeAccount, SUBDOMAIN, TOKEN } from "../test/fake-account";
import { type FakeSandbox, type FakeSandboxOptions, fakeSandbox } from "../test/fake-sandbox";
import { fakeSandboxAccount, sandboxRelease } from "../test/fake-sandbox-account";
import { fakeSelf } from "../test/fake-self";
import { fakeStep } from "../test/fake-step";
import { type InstallJobParams, runInstall } from "./install";
import type { JobEnv } from "./run-job";
import { runSourceBuild, type SourceBuildJobParams } from "./source-build";
import { runUninstall, type UninstallJobParams } from "./uninstall";
import type { BuildCleanupTarget } from "./uninstall-builds";
import { runUpdate, type UpdateJobParams } from "./update";

/**
 * Builds from a repository, end to end: the build for review (a
 * `source_build` job against a fake `SANDBOX` binding and a fake git host),
 * then the install and the rebuild-and-update from it through the ordinary
 * install and update jobs (the stateful fake account), and the rules for
 * such installs: recorded as not from the catalog, never updated by the
 * cron, and nothing of the repository in usage data.
 */

const NOW = 1_790_000_000_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NEWER = "fedcba9876543210fedcba9876543210fedcba98";
const VERSION = "0.0.0-20260920.0123456";
const NEWER_VERSION = "0.0.0-20260921.fedcba9";

/** What the sandbox Worker builds from the repository at `commit`: unsigned, worked out, not the catalog's. */
function repositoryBuild(
  commit: string,
  version: string,
  over: Pick<ArtifactFixtureOptions, "bindings" | "d1"> = {},
): Promise<ArtifactFixture> {
  const catalog = baseCatalog();
  return buildArtifactFixture({
    ...over,
    keyId: "unsigned",
    version,
    catalog: {
      name: "cut",
      summary: "Self-hosted link shortener.",
      tagline: "Built from MendyLanda/cut",
      categories: ["utilities"],
      maintainers: [],
      source: { ref: "main", sha: commit, version },
      install: { ...catalog.install, tier: "sandbox" },
      plan: "paid",
      requires: ["containers"],
      secrets: [{ name: "ADMIN_PASSWORD", label: "Admin password" }],
      vars: [],
      postInstall: [],
    },
  });
}

/** A fake git host: `main` at `commit`. */
function refsAt(commit: string): RemoteRefs {
  return {
    refs: new Map([
      ["HEAD", commit],
      ["refs/heads/main", commit],
      ["refs/tags/v1.0.0", NEWER],
    ]),
    head: "refs/heads/main",
  };
}

function accountFetch(account: ReturnType<typeof fakeAccount>) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(input).pathname.replace(`/client/v4/accounts/${ACC}`, "");
    const key = `${init?.method ?? "GET"} ${path}`;
    if (key === "GET /tokens/verify") {
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { status: "active" },
      });
    }
    if (/^PUT \/workers\/scripts\/[^/]+\/secrets$/.test(key)) {
      return Response.json({ success: true, errors: [], messages: [], result: {} });
    }
    return account.fetch(input, init);
  };
}

async function paidAccount(): Promise<void> {
  await writeSettings(createDb(env.DB), {
    [SETTING.accountId]: ACC,
    [SETTING.accountSubdomain]: SUBDOMAIN,
    [SETTING.accountPlan]: "paid",
  });
}

/** The catalog app a build from source starts from, when a test sets one. */
let catalogApp: Awaited<ReturnType<SourceBuildDeps["loadCatalogApp"]>> | null = null;

function buildDeps(
  sandbox: FakeSandbox | undefined,
  remote: ReadRefs,
  capture: (p: SourceBuildJobParams) => void,
  ids: () => string,
): SourceBuildDeps {
  return {
    db: env.DB,
    createJob: async (id, p) => {
      capture(p);
      return { id };
    },
    async sandbox() {
      if (sandbox === undefined) return { connected: false, info: null };
      const info: SandboxInfo = await sandboxInfo(sandbox);
      return { connected: true, info };
    },
    listRefs: async () => remote,
    loadCatalogApp: async () => {
      if (catalogApp === null) throw new Error("no catalog app in this test");
      return catalogApp;
    },
    newId: ids,
  };
}

/** Starts a build for review and runs its job; returns the build's id. */
async function build(opts: {
  fixture: ArtifactFixture;
  request?: Parameters<typeof startSourceBuildCore>[1];
  remote?: ReadRefs;
  sandbox?: FakeSandboxOptions;
  ids?: () => string;
}) {
  const sandbox = fakeSandbox(opts.fixture, opts.sandbox ?? {});
  let params: SourceBuildJobParams | null = null;
  let n = 0;
  const { jobId } = await startSourceBuildCore(
    buildDeps(
      sandbox,
      opts.remote ?? refsAt(COMMIT),
      (p) => {
        params = p;
      },
      opts.ids ?? (() => `b${++n}`),
    ),
    opts.request ?? {
      kind: "repository",
      repository: "https://github.com/MendyLanda/cut",
      costConfirmed: true,
    },
  );
  if (params === null) throw new Error("no Workflow params");
  const account = fakeAccount(opts.fixture);
  const fetch = accountFetch(account);
  const baseEnv: JobEnv = { DB: env.DB, KV: env.KV, CF_API_TOKEN: TOKEN, SANDBOX: sandbox };
  const step = fakeStep();
  let error: unknown = null;
  try {
    await runSourceBuild({
      params,
      step,
      env: { ...baseEnv, SELF: fakeSelf(baseEnv, { fetch, now: () => NOW }) },
      deps: { fetch, now: () => NOW },
    });
  } catch (e) {
    error = e;
  }
  const row = await env.DB.prepare("SELECT * FROM source_builds WHERE id = ?1")
    .bind(jobId)
    .first<Record<string, unknown>>();
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?1")
    .bind(jobId)
    .first<Record<string, unknown>>();
  return { jobId, params: params as SourceBuildJobParams, sandbox, step, error, row, job };
}

beforeEach(async () => {
  catalogApp = null;
  await reset();
  await createMigrator(migrations).ensure(env.DB);
  await paidAccount();
});

/** The queued job row an uninstall starts from, as starting one records it. */
async function queueUninstall(jobId: string, installId: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO jobs (id, install_id, kind, status) VALUES (?1, ?2, 'uninstall', 'queued')",
  )
    .bind(jobId, installId)
    .run();
}

describe("building a repository for review", () => {
  it("resolves the branch first, builds that commit, and records the verified build", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const r = await build({ fixture });
    expect(r.error).toBeNull();
    expect(r.job).toMatchObject({ kind: "source_build", status: "succeeded", install_id: null });
    expect(r.params).toMatchObject({
      repo: "MendyLanda/cut",
      ref: "main",
      commit: COMMIT,
      purpose: "install",
      origin: "repository",
      buildCommand: { mode: "detect" },
    });
    expect(r.sandbox.requests[0]).toMatchObject({
      protocol: 1,
      runId: `src-${r.jobId}`,
      repo: "MendyLanda/cut",
      ref: "main",
      commit: COMMIT,
    });
    expect(r.step.names).toEqual(
      expect.arrayContaining([
        "check sandbox Worker",
        "wait for the sandbox Worker to settle",
        "build in sandbox",
        "verify built manifest",
      ]),
    );
    expect(r.row).toMatchObject({
      status: "built",
      purpose: "install",
      origin: "repository",
      repo: "MendyLanda/cut",
      commit_sha: COMMIT,
      ref: "main",
      version: VERSION,
      digest: fixture.digest,
    });
    // Nothing was deployed, and no install exists yet.
    const installs = await env.DB.prepare("SELECT COUNT(*) AS n FROM installs").first<{
      n: number;
    }>();
    expect(installs?.n).toBe(0);
  });

  it("clones a private repository with the GitHub access token that read it, by secret name", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const token = { id: "01J8TOKEN00000000000000000", label: "Acme private" };
    const r = await build({ fixture, remote: { ...refsAt(COMMIT), token } });
    expect(r.error).toBeNull();
    expect(r.job).toMatchObject({ status: "succeeded" });
    expect(r.params.githubToken).toEqual(token);
    expect(r.sandbox.requests[0]).toMatchObject({
      commit: COMMIT,
      tokenSecret: `GITHUB_TOKEN_${token.id}`,
    });
    const logs = await env.DB.prepare("SELECT message FROM job_logs WHERE job_id = ?1")
      .bind(r.jobId)
      .all<{ message: string }>();
    expect(logs.results.some((l) => l.message.includes('GitHub access token "Acme private"'))).toBe(
      true,
    );
  });

  it("says to try again in a minute when a token added just now is not on the sandbox Worker yet", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const token = { id: "01J8TOKEN00000000000000000", label: "Acme private" };
    await env.DB.prepare(
      "INSERT INTO github_tokens (id, label, repositories, created_at) VALUES (?1, ?2, 'acme/*', ?3)",
    )
      .bind(token.id, token.label, NOW - 60_000)
      .run();
    const r = await build({
      fixture,
      remote: { ...refsAt(COMMIT), token },
      sandbox: {
        repositoryOutcome: () => ({
          ok: false,
          protocol: 1,
          sandboxVersion: "0.4.0",
          minutes: 0,
          logKey: null,
          log: "",
          stage: "checkout",
          message: `the sandbox Worker does not hold the GitHub access token GITHUB_TOKEN_${token.id}: if it was just added, try again in a minute`,
          retryable: false,
          exitCode: null,
        }),
      },
    });
    expect(r.job).toMatchObject({ status: "failed" });
    expect(String(r.job?.error)).toContain(
      'the GitHub access token "Acme private" was just added, and the sandbox Worker does not have it yet; try again in a minute',
    );
  });

  it("refuses a private build on a sandbox Worker that cannot use GitHub access tokens", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const r = await build({
      fixture,
      remote: { ...refsAt(COMMIT), token: { id: "01J8TOKEN00000000000000000", label: "Acme" } },
      sandbox: {
        info: {
          protocol: 1,
          sandboxVersion: "0.1.3",
          image: "docker.io/mendylanda/appflare-sandbox:0.1.3",
          features: ["self-deploying", "repository-builds"],
        },
      },
    });
    expect(r.job).toMatchObject({ status: "failed" });
    expect(String(r.job?.error)).toContain("cannot clone with a GitHub access token");
    expect(r.sandbox.requests).toEqual([]);
  });

  it("refuses a manifest that does not describe the commit it built", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const r = await build({
      fixture,
      sandbox: { manifestBytes: (await repositoryBuild(NEWER, VERSION)).manifestBytes },
    });
    expect(r.job).toMatchObject({ status: "failed" });
    expect(String(r.job?.error)).toMatch(/^verify built manifest: .*digest/);
    expect(r.row).toMatchObject({ status: "failed" });
  });

  it("refuses to start on a sandbox Worker that cannot build from a repository", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    await expect(
      build({
        fixture,
        sandbox: {
          info: {
            protocol: 1,
            sandboxVersion: "0.1.2",
            image: "docker.io/mendylanda/appflare-sandbox:0.1.2",
            features: ["self-deploying"],
          },
        },
      }),
    ).rejects.toThrow(/sandbox Worker 0\.1\.2 cannot build from a repository yet/);
  });

  it("refuses to start on Workers Free, without sandbox builds, or without the cost confirmation", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    await writeSettings(createDb(env.DB), { [SETTING.accountPlan]: "free" });
    await expect(build({ fixture })).rejects.toThrow(/needs the Workers Paid plan/);
    await paidAccount();
    await expect(
      startSourceBuildCore(
        buildDeps(
          undefined,
          refsAt(COMMIT),
          () => {},
          () => "x",
        ),
        {
          kind: "repository",
          repository: "MendyLanda/cut",
          costConfirmed: true,
        },
      ),
    ).rejects.toThrow(/Sandbox builds are off/);
    await expect(
      build({
        fixture,
        request: { kind: "repository", repository: "MendyLanda/cut", costConfirmed: false },
      }),
    ).rejects.toThrow(/Confirm its cost/);
  });

  it("turns sandbox builds on first when they are off, then builds once they are on", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const world = fakeSandboxAccount(await sandboxRelease(PINNED_SANDBOX_VERSION));
    const created: Array<{ id: string; params: unknown }> = [];
    let n = 0;
    const deps: SourceBuildDeps = {
      ...buildDeps(
        undefined,
        refsAt(COMMIT),
        () => {},
        () => `s${++n}`,
      ),
      createJob: async (id, params) => {
        created.push({ id, params });
        return { id };
      },
      autoEnable: {
        client: async () => createClient({ accountId: ACC, token: TOKEN, fetch: world.fetch }),
        releaseProblem: (version) =>
          sandboxReleaseProblem(world.fetch, {}, version, { viaApi: false }),
        createJob: async (id, params) => {
          created.push({ id, params });
          return { id };
        },
        currentVersion: "0.5.0",
      },
    };
    const request = {
      kind: "repository",
      repository: "MendyLanda/cut",
      costConfirmed: true,
    } as const;
    const { jobId } = await startSourceBuildCore(deps, request);
    expect(jobId).toBe("s2");
    // The enable job (s3; s1 is the install id the build is for) first, then the build.
    expect(created.map((c) => c.id)).toEqual(["s3", "s2"]);
    const params = created[1]?.params as SourceBuildJobParams;
    expect(params.sandboxEnableJob).toBe("s3");
    const enable = await env.DB.prepare("SELECT * FROM jobs WHERE id = 's3'").first<
      Record<string, unknown>
    >();
    expect(enable).toMatchObject({ kind: "sandbox_enable", status: "queued" });

    // A second build while that enable job runs waits for the same one.
    const second = await startSourceBuildCore(deps, request);
    expect(created.at(-1)?.params).toMatchObject({ sandboxEnableJob: "s3" });
    expect(created.filter((c) => c.id === "s3")).toHaveLength(1);
    expect(second.jobId).not.toBe("s3");

    // The enable job finishes; the build (now with its binding) waits, then builds.
    await env.DB.prepare("UPDATE jobs SET status = 'succeeded' WHERE id = 's3'").run();
    const sandbox = fakeSandbox(fixture);
    const account = fakeAccount(fixture);
    const fetch = accountFetch(account);
    const baseEnv: JobEnv = { DB: env.DB, KV: env.KV, CF_API_TOKEN: TOKEN, SANDBOX: sandbox };
    const step = fakeStep();
    await runSourceBuild({
      params,
      step,
      env: { ...baseEnv, SELF: fakeSelf(baseEnv, { fetch, now: () => NOW }) },
      deps: { fetch, now: () => NOW },
    });
    expect(step.names.slice(0, 4)).toEqual([
      "start",
      "wait for sandbox builds (1)",
      "check sandbox Worker",
      "wait for the sandbox Worker to settle",
    ]);
    const job = await env.DB.prepare("SELECT status FROM jobs WHERE id = 's2'").first();
    expect(job).toMatchObject({ status: "succeeded" });

    // Usage data counts the enable as one Appflare started by itself.
    const props = jobProperties(
      {
        id: "s3",
        kind: "sandbox_enable",
        status: "succeeded",
        inputJson: enable?.input_json as string,
        error: null,
        startedAt: null,
        finishedAt: null,
        appSlug: null,
        installVersion: null,
        buildKind: null,
        snapshotTargetVersion: null,
        startedBy: "admin",
      },
      true,
      null,
    );
    expect(props).toMatchObject({ kind: "sandbox_enable", trigger: "auto" });
  });

  it("refuses to turn sandbox builds on when the account lacks something, naming it", async () => {
    const world = fakeSandboxAccount(await sandboxRelease(PINNED_SANDBOX_VERSION), {
      r2Enabled: false,
    });
    const deps: SourceBuildDeps = {
      ...buildDeps(
        undefined,
        refsAt(COMMIT),
        () => {},
        () => "r",
      ),
      autoEnable: {
        client: async () => createClient({ accountId: ACC, token: TOKEN, fetch: world.fetch }),
        releaseProblem: async () => null,
        createJob: async () => {
          throw new Error("not reached");
        },
        currentVersion: "0.5.0",
      },
    };
    await expect(
      startSourceBuildCore(deps, {
        kind: "repository",
        repository: "MendyLanda/cut",
        costConfirmed: true,
      }),
    ).rejects.toThrow(
      /Sandbox builds are off, and Appflare cannot turn them on: R2 is not enabled on this account.*\/settings\/account#capability-sandbox/,
    );
    expect(await env.DB.prepare("SELECT id FROM jobs").all()).toMatchObject({ results: [] });
  });

  it("refuses a branch the repository does not have before any container starts", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    await expect(
      build({
        fixture,
        request: {
          kind: "repository",
          repository: "https://github.com/MendyLanda/cut/tree/nope",
          costConfirmed: true,
        },
      }),
    ).rejects.toThrow("MendyLanda/cut has no branch or tag named nope.");
  });

  it("throws a build away and deletes its objects", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const r = await build({ fixture });
    const cleanups: Array<{ installId: string; keep: string[] }> = [];
    await discardSourceBuildCore(
      {
        db: env.DB,
        cleanup: async (installId, keep) => {
          cleanups.push({ installId, keep });
        },
      },
      r.jobId,
    );
    expect(cleanups).toEqual([{ installId: r.params.installId, keep: [] }]);
    const row = await env.DB.prepare("SELECT status FROM source_builds WHERE id = ?1")
      .bind(r.jobId)
      .first<{ status: string }>();
    expect(row?.status).toBe("discarded");
    await expect(
      installSourceBuildCore(
        { db: env.DB, createJob: async (id) => ({ id }) },
        {
          buildId: r.jobId,
          workerName: "cut",
          secrets: { ADMIN_PASSWORD: "pw" },
          vars: {},
          paidConfirmed: true,
          requirementsConfirmed: true,
        },
      ),
    ).rejects.toThrow(/thrown away/);
  });
});

/** Builds the repository, then installs the build through the install job. */
async function installFromRepository() {
  const fixture = await repositoryBuild(COMMIT, VERSION);
  const built = await build({ fixture });
  let params: InstallJobParams | null = null;
  const started = await installSourceBuildCore(
    {
      db: env.DB,
      createJob: async (id, p) => {
        if (p.kind === "install") params = p;
        return { id };
      },
      newId: () => "install-job",
    },
    {
      buildId: built.jobId,
      workerName: "cut",
      secrets: { ADMIN_PASSWORD: "pw" },
      vars: {},
      paidConfirmed: false,
      requirementsConfirmed: true,
    },
  );
  if (params === null) throw new Error("no Workflow params");
  const account = fakeAccount(fixture);
  const fetch = accountFetch(account);
  const baseEnv: JobEnv = { DB: env.DB, KV: env.KV, CF_API_TOKEN: TOKEN, SANDBOX: built.sandbox };
  let error: unknown = null;
  try {
    await runInstall({
      params,
      step: fakeStep(),
      env: { ...baseEnv, SELF: fakeSelf(baseEnv, { fetch, now: () => NOW }) },
      deps: { fetch, now: () => NOW },
    });
  } catch (e) {
    error = e;
  }
  const install = await env.DB.prepare("SELECT * FROM installs WHERE id = ?1")
    .bind(started.installId)
    .first<Record<string, unknown>>();
  return { built, started, params: params as InstallJobParams, error, install, account };
}

describe("installing a reviewed build", () => {
  it("installs it as it was built and records it as not from the catalog", async () => {
    const r = await installFromRepository();
    expect(r.error).toBeNull();
    expect(r.started.installId).toBe(r.built.params.installId);
    expect(r.params.prebuilt).toMatchObject({
      buildId: r.built.jobId,
      origin: "repository",
      commit: COMMIT,
      version: VERSION,
    });
    // Nothing is built again: the install reads the reviewed build.
    expect(r.built.sandbox.requests).toHaveLength(1);
    expect(r.install).toMatchObject({
      status: "installed",
      app_slug: "repository:MendyLanda/cut",
      origin: "repository",
      source_url: "https://github.com/MendyLanda/cut",
      source_ref: "main",
      pin_sha: COMMIT,
      build_kind: "sandbox",
      catalog_version: VERSION,
      artifact_url: `https://sandbox/builds/${r.started.installId}/${VERSION}/cut-${VERSION}.zip`,
    });
    const row = await env.DB.prepare("SELECT status FROM source_builds WHERE id = ?1")
      .bind(r.built.jobId)
      .first<{ status: string }>();
    expect(row?.status).toBe("used");
  });

  it("checks live that the account can protect it before an install with Cloudflare Access", async () => {
    const fixture = await repositoryBuild(COMMIT, VERSION);
    const built = await build({ fixture });
    const created: string[] = [];
    const deps = {
      db: env.DB,
      createJob: async (id: string) => {
        created.push(id);
        return { id };
      },
      accessPreflight: async () => ({
        message: INSTALL_ACCESS_MESSAGES.tokensPermission,
        unchecked: false,
      }),
    };
    const form = {
      buildId: built.jobId,
      workerName: "cut",
      secrets: { ADMIN_PASSWORD: "pw" },
      vars: {},
      paidConfirmed: true,
      requirementsConfirmed: true,
    };
    await expect(installSourceBuildCore(deps, { ...form, access: true })).rejects.toThrow(
      `needs Cloudflare Access, which this account cannot provide yet: ${INSTALL_ACCESS_MESSAGES.tokensPermission}`,
    );
    expect(created).toEqual([]);
    // Cloudflare could not be asked: that alone is the refusal.
    const unchecked = INSTALL_ACCESS_MESSAGES.unchecked("HTTP 500");
    const refused = await installSourceBuildCore(
      { ...deps, accessPreflight: async () => ({ message: unchecked, unchecked: true }) },
      { ...form, access: true },
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect((refused as Error | null)?.message).toBe(unchecked);
    expect(created).toEqual([]);
    // Unprotected, the check is not asked.
    await installSourceBuildCore(deps, form);
    expect(created).toHaveLength(1);
  });

  it("installs a build once", async () => {
    const r = await installFromRepository();
    await expect(
      installSourceBuildCore(
        { db: env.DB, createJob: async (id) => ({ id }) },
        {
          buildId: r.built.jobId,
          workerName: "cut-2",
          secrets: { ADMIN_PASSWORD: "pw" },
          vars: {},
          paidConfirmed: true,
          requirementsConfirmed: true,
        },
      ),
    ).rejects.toThrow(/already installed/);
  });

  it("is never updated by the cron, whatever the catalog lists under the same name", async () => {
    const r = await installFromRepository();
    await env.DB.prepare("UPDATE installs SET auto_update = 'on' WHERE id = ?1")
      .bind(r.started.installId)
      .run();
    const catalogCut = (await buildArtifactFixture({ version: "9.9.9" })).index;
    const rows = await readCandidateRows(env.DB);
    const candidates = await updateCandidates(
      env.DB,
      rows,
      new Map([
        ...lookupOf([catalogCut]),
        [
          "repository:cut",
          {
            key: "repository:cut",
            app: catalogCut,
            source: OFFICIAL_SOURCE,
            trust: OFFICIAL_TRUST,
          },
        ],
      ]),
    );
    expect(planAppUpdates(candidates, true)).toEqual([
      { installId: r.started.installId, action: "skip", reason: "not-in-catalog" },
    ]);
  });

  it("sends nothing of the repository in usage data: the kind and the outcome only", async () => {
    const r = await installFromRepository();
    const jobs = (
      await env.DB.prepare(
        "SELECT j.*, i.app_slug, i.catalog_version, i.build_kind FROM jobs j LEFT JOIN installs i ON i.id = j.install_id",
      ).all<Record<string, unknown>>()
    ).results;
    expect(jobs.map((j) => j.kind).sort()).toEqual(["install", "source_build"]);
    for (const j of jobs) {
      const props = jobProperties(
        {
          id: String(j.id),
          kind: String(j.kind),
          status: String(j.status),
          inputJson: j.input_json as string | null,
          error: null,
          startedAt: null,
          finishedAt: null,
          appSlug: (j.app_slug as string | null) ?? null,
          installVersion: (j.catalog_version as string | null) ?? null,
          buildKind: (j.build_kind as string | null) ?? null,
          snapshotTargetVersion: null,
          startedBy: "admin",
        },
        true,
        // The index is not known: slugs are sent as they are, except a repository's.
        null,
      );
      expect(props).toMatchObject({ slug: "custom", origin: "repository", catalog_version: null });
      expect(JSON.stringify(props)).not.toMatch(/github|MendyLanda|cut/i);
    }
    expect(r.install?.origin).toBe("repository");
  });
});

/**
 * "Install again" of an install from a repository: the failed install's
 * leftovers are removed by an uninstall job, then the new install reads the
 * same build where it is stored (or a new build of the same repository),
 * against the account and sandbox Worker the failed install used.
 */
describe("installing a build from a repository again", () => {
  const withData: Pick<ArtifactFixtureOptions, "bindings" | "d1"> = {
    bindings: [
      { type: "kv_namespace", name: "CUT_KV" },
      { type: "d1", name: "DB" },
    ],
    d1: { DB: [{ name: "0001_init.sql", content: "CREATE TABLE links (id TEXT);" }] },
  };
  const form = {
    workerName: "cut",
    secrets: { ADMIN_PASSWORD: "pw" },
    vars: {},
    paidConfirmed: true,
    requirementsConfirmed: true,
  };

  function jobEnvOf(sandbox: FakeSandbox, fetch: ReturnType<typeof accountFetch>) {
    const baseEnv: JobEnv = { DB: env.DB, KV: env.KV, CF_API_TOKEN: TOKEN, SANDBOX: sandbox };
    return { ...baseEnv, SELF: fakeSelf(baseEnv, { fetch, now: () => NOW }) };
  }

  async function status(table: "installs" | "jobs", id: string) {
    return env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?1`)
      .bind(id)
      .first<Record<string, unknown>>();
  }

  /**
   * Builds the repository and installs it; the install fails at its
   * migration, after its KV namespace, D1 database and Worker exist. So do
   * the next `failures - 1` installs into the same account.
   */
  async function failedInstall(failures = 1) {
    const fixture = await repositoryBuild(COMMIT, VERSION, withData);
    const built = await build({ fixture });
    const account = fakeAccount(fixture, {
      failMigration: { file: "0001_init.sql", status: 400, times: failures },
    });
    const fetch = accountFetch(account);
    let params: InstallJobParams | null = null;
    const started = await installSourceBuildCore(
      {
        db: env.DB,
        createJob: async (id, p) => {
          if (p.kind === "install") params = p;
          return { id };
        },
        newId: () => "install-job",
      },
      { buildId: built.jobId, ...form },
    );
    if (params === null) throw new Error("no Workflow params");
    await runInstall({
      params,
      step: fakeStep(),
      env: jobEnvOf(built.sandbox, fetch),
      deps: { fetch, now: () => NOW },
    }).catch(() => undefined);
    return { fixture, built, account, fetch, installId: started.installId };
  }

  type Failed = Awaited<ReturnType<typeof failedInstall>>;

  /** Starts installing `failed` again from `buildId`, as the review's form sends it. */
  async function startAgain(
    failed: Failed,
    buildId: string,
    deps: Partial<InstallSourceDeps> = {},
  ) {
    const created: Array<InstallJobParams | UninstallJobParams> = [];
    let n = 0;
    const ids = await installSourceBuildCore(
      {
        db: env.DB,
        createJob: async (id, p) => {
          created.push(p);
          return { id };
        },
        // The failed install's own Worker is in the account until its removal.
        listAccountWorkers: async () => ["cut"],
        buildFiles: sandboxBuildFiles({ SANDBOX: failed.built.sandbox }),
        newId: () => `again${++n}`,
        ...deps,
      },
      { buildId, ...form, replaces: failed.installId },
    );
    const cleanup = created.find((p): p is UninstallJobParams => p.kind === "uninstall");
    const job = created.find((p): p is InstallJobParams => p.kind === "install");
    if (job === undefined) throw new Error("no install job");
    return { ...ids, cleanup, job, created };
  }

  /** Runs the removal, then the new install, with the sandbox Worker holding the build. */
  async function runJobs(
    failed: Failed,
    started: Awaited<ReturnType<typeof startAgain>>,
    sandbox: FakeSandbox = failed.built.sandbox,
  ) {
    const jobEnv = jobEnvOf(sandbox, failed.fetch);
    const deps = { fetch: failed.fetch, now: () => NOW };
    if (started.cleanup !== undefined) {
      await runUninstall({ params: started.cleanup, step: fakeStep(), env: jobEnv, deps });
    }
    let error: unknown = null;
    try {
      await runInstall({ params: started.job, step: fakeStep(), env: jobEnv, deps });
    } catch (e) {
      error = e;
    }
    return {
      error,
      jobEnv,
      deps,
      oldInstall: await status("installs", failed.installId),
      newInstall: await status("installs", started.installId),
    };
  }

  it("installs the same build again: the removal keeps its files, the new install reads them where they are", async () => {
    const failed = await failedInstall();
    expect(await status("installs", failed.installId)).toMatchObject({ status: "failed" });
    expect(failed.account.state.kv.map((n) => n.title)).toEqual(["cut-cut-kv"]);
    const zip = `builds/${failed.installId}/${VERSION}/cut-${VERSION}.zip`;

    const started = await startAgain(failed, failed.built.jobId);
    // The removal first, then the install, which waits for it; under an id of its own.
    expect(started.created.map((p) => p.kind)).toEqual(["uninstall", "install"]);
    expect(started.installId).not.toBe(failed.installId);
    expect(started.job.cleanupJob).toBe(started.cleanup?.jobId);
    expect(started.job.prebuilt).toMatchObject({
      buildId: failed.built.jobId,
      artifactKey: zip,
      storedUnder: failed.installId,
    });
    expect(await status("installs", failed.installId)).toMatchObject({ status: "uninstalling" });

    const r = await runJobs(failed, started);
    expect(r.error).toBeNull();
    expect(r.oldInstall).toMatchObject({ status: "uninstalled" });
    expect(r.newInstall).toMatchObject({
      status: "installed",
      origin: "repository",
      pin_sha: COMMIT,
      artifact_url: `https://sandbox/${zip}`,
    });
    // Nothing was built again, and the removal kept the build installed again.
    expect(failed.built.sandbox.requests).toHaveLength(1);
    expect(failed.built.sandbox.cleanups).toEqual([
      { installId: failed.installId, keepVersions: [VERSION] },
    ]);
    // One of each in the account.
    expect(failed.account.state.kv.map((n) => n.title)).toEqual(["cut-cut-kv"]);
    expect(failed.account.state.d1.map((d) => d.name)).toEqual(["cut-db"]);
    expect(await status("source_builds" as "jobs", failed.built.jobId)).toMatchObject({
      status: "used",
    });

    // Uninstalling the new install deletes its builds and the one it was installed from.
    await queueUninstall("job-u", started.installId);
    await runUninstall({
      params: {
        kind: "uninstall",
        jobId: "job-u",
        installId: started.installId,
        deleteResources: [],
      },
      step: fakeStep(),
      env: r.jobEnv,
      deps: r.deps,
    });
    expect(failed.built.sandbox.cleanups.slice(1)).toEqual([
      { installId: started.installId, keepVersions: [] },
      { installId: failed.installId, keepVersions: [] },
    ]);
    const left = await failed.built.sandbox.fetch(sandboxObjectUrl(zip), { method: "HEAD" });
    expect(left.status).toBe(404);
  });

  it("refuses to start when the build's files are gone, and builds the same repository again", async () => {
    const failed = await failedInstall();
    // Sandbox builds were turned off and on again: the bucket is new.
    await failed.built.sandbox.cleanup({ installId: failed.installId, keepVersions: [] });
    await expect(startAgain(failed, failed.built.jobId)).rejects.toThrow(
      "The build's files are no longer in the sandbox Worker's bucket. Reload the page to build it again.",
    );
    expect(await status("installs", failed.installId)).toMatchObject({ status: "failed" });
    const files = sandboxBuildFiles({ SANDBOX: failed.built.sandbox });
    const record = await readInstallAgain(env.DB, failed.installId, { buildFiles: files });
    expect(record?.source).toMatchObject({
      origin: "repository",
      repo: "MendyLanda/cut",
      ref: "main",
      buildId: failed.built.jobId,
      build: { state: "gone", cause: "missing" },
    });

    // The same repository, branch and build command, built again.
    const request = await installAgainBuildRequest(env.DB, failed.installId);
    expect(request).toEqual({
      ok: true,
      request: {
        kind: "repository",
        repository: "MendyLanda/cut",
        ref: "main",
        buildCommand: { mode: "detect" },
        costConfirmed: false,
      },
    });
    if (!request.ok) throw new Error(request.refusal);
    let n = 0;
    const rebuilt = await build({
      fixture: failed.fixture,
      request: { ...request.request, costConfirmed: true },
      ids: () => `rebuild${++n}`,
    });
    expect(rebuilt.row).toMatchObject({ status: "built", commit_sha: COMMIT });

    const started = await startAgain(failed, rebuilt.jobId, {
      buildFiles: sandboxBuildFiles({ SANDBOX: rebuilt.sandbox }),
    });
    // A new build is installed as any other: under the install id it was built for.
    expect(started.installId).toBe(rebuilt.params.installId);
    expect(started.job.prebuilt?.storedUnder).toBeUndefined();
    const r = await runJobs(failed, started, rebuilt.sandbox);
    expect(r.error).toBeNull();
    expect(r.newInstall).toMatchObject({ status: "installed" });
    expect(r.oldInstall).toMatchObject({ status: "uninstalled" });
    // Nothing reads the failed install's builds any more: all of them go.
    expect(rebuilt.sandbox.cleanups).toEqual([{ installId: failed.installId, keepVersions: [] }]);
    expect(failed.account.state.kv.map((k) => k.title)).toEqual(["cut-cut-kv"]);
  });

  it("retires a failed install that left nothing at once, deleting its builds but the one installed again", async () => {
    const failed = await failedInstall();
    await env.DB.prepare("UPDATE resources SET deleted_at = 1 WHERE install_id = ?1")
      .bind(failed.installId)
      .run();
    const cleanups: BuildCleanupTarget[] = [];
    const started = await startAgain(failed, failed.built.jobId, {
      listAccountWorkers: async () => [],
      cleanupBuilds: async (target) => {
        cleanups.push(target);
      },
    });
    expect(started.created.map((p) => p.kind)).toEqual(["install"]);
    expect(started.job.cleanupJob).toBeUndefined();
    expect(await status("installs", failed.installId)).toMatchObject({ status: "uninstalled" });
    expect(cleanups).toEqual([{ installId: failed.installId, keepVersions: [VERSION] }]);
  });

  it("installs again an install that was itself installed again: both read the first build where it is stored", async () => {
    // The install that replaces the failed one fails the same way.
    const failed = await failedInstall(2);
    const zip = `builds/${failed.installId}/${VERSION}/cut-${VERSION}.zip`;
    const second = await startAgain(failed, failed.built.jobId);
    const r2 = await runJobs(failed, second);
    expect(r2.error).not.toBeNull();
    expect(r2.newInstall).toMatchObject({
      status: "failed",
      artifact_url: `https://sandbox/${zip}`,
    });

    let n = 0;
    const secondFailed = { ...failed, installId: second.installId };
    const third = await startAgain(secondFailed, failed.built.jobId, {
      newId: () => `third${++n}`,
    });
    expect(third.created.map((p) => p.kind)).toEqual(["uninstall", "install"]);
    expect(third.job.prebuilt).toMatchObject({
      buildId: failed.built.jobId,
      artifactKey: zip,
      storedUnder: failed.installId,
    });
    const r3 = await runJobs(secondFailed, third);
    expect(r3.error).toBeNull();
    expect(r3.oldInstall).toMatchObject({ status: "uninstalled" });
    expect(r3.newInstall).toMatchObject({
      status: "installed",
      artifact_url: `https://sandbox/${zip}`,
    });
    // Built once; each removal kept the build for the install after it.
    expect(failed.built.sandbox.requests).toHaveLength(1);
    expect(failed.built.sandbox.cleanups).toEqual([
      { installId: failed.installId, keepVersions: [VERSION] },
      { installId: second.installId, keepVersions: [] },
      { installId: failed.installId, keepVersions: [VERSION] },
    ]);
    expect(failed.account.state.kv.map((k) => k.title)).toEqual(["cut-cut-kv"]);

    // The last install's uninstall deletes the build at last.
    await queueUninstall("job-u", third.installId);
    await runUninstall({
      params: {
        kind: "uninstall",
        jobId: "job-u",
        installId: third.installId,
        deleteResources: [],
      },
      step: fakeStep(),
      env: r3.jobEnv,
      deps: r3.deps,
    });
    expect(failed.built.sandbox.cleanups.slice(3)).toEqual([
      { installId: third.installId, keepVersions: [] },
      { installId: failed.installId, keepVersions: [] },
    ]);
    const left = await failed.built.sandbox.fetch(sandboxObjectUrl(zip), { method: "HEAD" });
    expect(left.status).toBe(404);
  });

  it("uninstalling a failed install made from another's build deletes that build, once the other is gone", async () => {
    const failed = await failedInstall(2);
    const zip = `builds/${failed.installId}/${VERSION}/cut-${VERSION}.zip`;
    const second = await startAgain(failed, failed.built.jobId);
    const r = await runJobs(failed, second);
    expect(r.oldInstall).toMatchObject({ status: "uninstalled" });
    expect(r.newInstall).toMatchObject({ status: "failed" });
    const data = await env.DB.prepare(
      "SELECT id FROM resources WHERE install_id = ?1 AND kind IN ('kv', 'd1') AND deleted_at IS NULL",
    )
      .bind(second.installId)
      .all<{ id: string }>();
    await queueUninstall("job-u", second.installId);
    await runUninstall({
      params: {
        kind: "uninstall",
        jobId: "job-u",
        installId: second.installId,
        deleteResources: data.results.map((row) => row.id),
      },
      step: fakeStep(),
      env: r.jobEnv,
      deps: r.deps,
    });
    expect(await status("installs", second.installId)).toMatchObject({ status: "uninstalled" });
    expect(failed.built.sandbox.cleanups).toEqual([
      { installId: failed.installId, keepVersions: [VERSION] },
      { installId: second.installId, keepVersions: [] },
      { installId: failed.installId, keepVersions: [] },
    ]);
    const left = await failed.built.sandbox.fetch(sandboxObjectUrl(zip), { method: "HEAD" });
    expect(left.status).toBe(404);
    expect(failed.account.state.kv).toEqual([]);
  });

  it("deletes the build a failed install read when a new install takes its Worker name and retires it", async () => {
    const failed = await failedInstall();
    const zip = `builds/${failed.installId}/${VERSION}/cut-${VERSION}.zip`;
    const second = await startAgain(failed, failed.built.jobId);
    // The removal runs; then the new install fails before it creates anything.
    failed.account.state.failOnce.set("POST /storage/kv/namespaces", 400);
    const r = await runJobs(failed, second);
    expect(r.newInstall).toMatchObject({ status: "failed" });
    const held = await env.DB.prepare(
      "SELECT count(*) AS n FROM resources WHERE install_id = ?1 AND deleted_at IS NULL",
    )
      .bind(second.installId)
      .first<{ n: number }>();
    expect(held?.n).toBe(0);

    // A fresh build installed under the same Worker name, not "Install again".
    let n = 0;
    const fresh = await build({ fixture: failed.fixture, ids: () => `fresh${++n}` });
    await installSourceBuildCore(
      {
        db: env.DB,
        createJob: async (id) => ({ id }),
        cleanupBuilds: async (target) => {
          await failed.built.sandbox.cleanup(target);
        },
      },
      { buildId: fresh.jobId, ...form },
    );
    expect(await status("installs", second.installId)).toMatchObject({ status: "uninstalled" });
    expect(failed.built.sandbox.cleanups).toEqual([
      { installId: failed.installId, keepVersions: [VERSION] },
      { installId: second.installId, keepVersions: [] },
      { installId: failed.installId, keepVersions: [] },
    ]);
    const left = await failed.built.sandbox.fetch(sandboxObjectUrl(zip), { method: "HEAD" });
    expect(left.status).toBe(404);
  });

  it("installs again only a failed install of the same app, and not twice", async () => {
    const failed = await failedInstall();
    await env.DB.prepare("UPDATE installs SET app_slug = 'repository:other/app' WHERE id = ?1")
      .bind(failed.installId)
      .run();
    await expect(startAgain(failed, failed.built.jobId)).rejects.toThrow(
      "Install again installs the same app again; this form is for another one.",
    );
    await env.DB.prepare(
      "UPDATE installs SET app_slug = 'cut', origin = 'catalog', catalog_id = NULL WHERE id = ?1",
    )
      .bind(failed.installId)
      .run();
    await expect(startAgain(failed, failed.built.jobId)).rejects.toThrow(
      "This install came from the catalog, so it is installed again from the app's catalog page.",
    );
    await env.DB.prepare(
      "UPDATE installs SET app_slug = 'repository:MendyLanda/cut', origin = 'repository' WHERE id = ?1",
    )
      .bind(failed.installId)
      .run();
    await startAgain(failed, failed.built.jobId);
    // Replaced already: it is being removed, not failed.
    await expect(startAgain(failed, failed.built.jobId)).rejects.toThrow(
      /Only an install that did not finish can be installed again/,
    );
  });
});

describe("building a catalog app from source", () => {
  /** The catalog's Cut, and a build of it at `commit` that keeps (or changes) its manifest. */
  async function fromSource(
    change?: (catalog: CatalogManifest) => CatalogInput,
    options: {
      catalog?: (catalog: CatalogManifest) => CatalogInput;
      sandbox?: FakeSandboxOptions;
    } = {},
  ) {
    const released = await buildArtifactFixture();
    const listed = catalogManifestSchema.parse(
      options.catalog?.(released.manifest.catalog) ?? released.manifest.catalog,
    );
    catalogApp = { app: released.index, catalog: listed };
    const kept = released.manifest.catalog;
    const built = change === undefined ? kept : change(kept);
    const fixture = await buildArtifactFixture({
      keyId: "unsigned",
      version: VERSION,
      catalog: {
        ...built,
        source: { ref: "main", sha: COMMIT, version: VERSION },
        install: { ...built.install, tier: "sandbox" },
      },
    });
    return build({
      fixture,
      request: { kind: "source", slug: "cut", ref: "main", costConfirmed: true },
      ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    });
  }

  it("refuses an app that lists install directories on a sandbox Worker that predates them", async () => {
    const r = await fromSource(undefined, {
      catalog: (c) => ({ ...c, install: { ...c.install, installDirs: [{ path: "." }] } }),
      sandbox: {
        info: {
          protocol: 1,
          sandboxVersion: "0.1.4",
          image: "docker.io/mendylanda/appflare-sandbox:0.1.4",
          features: ["self-deploying", "repository-builds", "github-tokens"],
        },
      },
    });
    expect(r.job).toMatchObject({ status: "failed" });
    expect(String(r.job?.error)).toContain(
      "the sandbox Worker 0.1.4 cannot install the directories this app lists (install.installDirs)",
    );
    expect(r.sandbox.requests).toEqual([]);
  });

  it("refuses an app that patches its wrangler config on a sandbox Worker that predates patches", async () => {
    const r = await fromSource(undefined, {
      catalog: (c) => ({ ...c, install: { ...c.install, configPatch: { build: null } } }),
      sandbox: {
        info: {
          protocol: 1,
          sandboxVersion: "0.1.4",
          image: "docker.io/mendylanda/appflare-sandbox:0.1.4",
          features: ["self-deploying", "repository-builds", "github-tokens", "install-dirs"],
        },
      },
    });
    expect(r.job).toMatchObject({ status: "failed" });
    expect(String(r.job?.error)).toContain(
      "the sandbox Worker 0.1.4 cannot apply this app's wrangler config patch (install.configPatch)",
    );
    expect(r.sandbox.requests).toEqual([]);
  });

  it("builds an app that patches its wrangler config on a sandbox Worker that applies patches", async () => {
    const configPatch = { build: null };
    const r = await fromSource(undefined, {
      catalog: (c) => ({ ...c, install: { ...c.install, configPatch } }),
    });
    expect(r.error).toBeNull();
    expect(r.sandbox.requests[0]).toMatchObject({ baseline: { install: { configPatch } } });
  });

  it("builds the catalog's repository with the catalog manifest as the baseline", async () => {
    const r = await fromSource();
    expect(r.error).toBeNull();
    expect(r.params).toMatchObject({
      origin: "source",
      repo: "MendyLanda/cut",
      commit: COMMIT,
      baseline: { slug: "cut", name: "Cut" },
    });
    expect(r.sandbox.requests[0]).toMatchObject({ baseline: { slug: "cut" } });
    expect(r.row).toMatchObject({ status: "built", origin: "source", app_slug: "cut" });
  });

  it("refuses a build whose manifest asks for more than the catalog's does", async () => {
    const r = await fromSource((c) => ({
      ...c,
      secrets: [...c.secrets, { name: "EXTRA", label: "Extra" }],
    }));
    expect(r.job).toMatchObject({ status: "failed" });
    expect(String(r.job?.error)).toContain("its catalog manifest is not the catalog's");
  });
});

describe("checking for changes and rebuilding", () => {
  it("finds the newest commit of the branch the install follows", async () => {
    const r = await installFromRepository();
    const deps = { db: env.DB, listRefs: async () => refsAt(NEWER) };
    await expect(checkSourceChangesCore(deps, r.started.installId)).resolves.toEqual({
      repo: "MendyLanda/cut",
      ref: "main",
      pinned: false,
      installed: COMMIT,
      latest: NEWER,
      changed: true,
    });
    await expect(
      checkSourceChangesCore(
        { ...deps, listRefs: async () => refsAt(COMMIT) },
        r.started.installId,
      ),
    ).resolves.toMatchObject({ changed: false });
  });

  it.each([undefined, "v1.0.0"])("updates the same install from ref %s", async (ref) => {
    const installed = await installFromRepository();
    const installId = installed.started.installId;
    const expectedRef = ref ?? "main";
    const next = await repositoryBuild(NEWER, NEWER_VERSION);
    const rebuilt = await build({
      fixture: next,
      remote: refsAt(ref === undefined ? NEWER : COMMIT),
      request: startSourceBuildInput.parse({
        kind: "rebuild",
        installId,
        ref,
        costConfirmed: true,
      }),
      ids: () => "rebuild-1",
    });
    expect(rebuilt.error).toBeNull();
    expect(rebuilt.params).toMatchObject({
      installId,
      purpose: "update",
      origin: "repository",
      ref: expectedRef,
      commit: NEWER,
      // A rebuild never replaces the objects of the version that runs.
      avoidVersions: [VERSION],
    });
    expect(rebuilt.row).toMatchObject({ requested_ref: expectedRef, ref: expectedRef });
    expect(rebuilt.job).toMatchObject({ install_id: installId, status: "succeeded" });

    let params: UpdateJobParams | null = null;
    const started = await updateFromSourceBuildCore(
      {
        db: env.DB,
        createJob: async (id, p) => {
          params = p;
          return { id };
        },
        newId: () => "update-job",
      },
      { buildId: rebuilt.jobId },
    );
    expect(started.jobId).toBe("update-job");
    if (params === null) throw new Error("no Workflow params");
    const serving = installed.account.state.deployments[0]?.versions[0]?.version_id;
    expect(serving).toBeDefined();
    const account = fakeAccount(next, {
      deployments: [{ id: "dep-0", versions: [{ version_id: serving ?? "", percentage: 100 }] }],
      previews: [{ status: 200, body: "ok" }],
    });
    const fetch = accountFetch(account);
    const baseEnv: JobEnv = {
      DB: env.DB,
      KV: env.KV,
      CF_API_TOKEN: TOKEN,
      SANDBOX: rebuilt.sandbox,
    };
    await runUpdate({
      params,
      step: fakeStep(),
      env: { ...baseEnv, SELF: fakeSelf(baseEnv, { fetch, now: () => NOW }) },
      deps: { fetch, now: () => NOW },
    });
    const install = await env.DB.prepare("SELECT * FROM installs WHERE id = ?1")
      .bind(installId)
      .first<Record<string, unknown>>();
    expect(install).toMatchObject({
      status: "installed",
      origin: "repository",
      source_ref: expectedRef,
      pin_sha: NEWER,
      catalog_version: NEWER_VERSION,
    });
    const snapshot = await env.DB.prepare(
      "SELECT * FROM snapshots WHERE job_id = 'update-job'",
    ).first<Record<string, unknown>>();
    expect(snapshot).toMatchObject({
      origin: "repository",
      source_ref: "main",
      pin_sha: COMMIT,
      catalog_version: VERSION,
    });
    // The update kept the new build and the one a rollback returns to.
    expect(rebuilt.sandbox.cleanups.at(-1)).toEqual({
      installId,
      keepVersions: [NEWER_VERSION, VERSION],
    });
  });

  it("shows how a rebuild changes the app's email, and starts only once that is confirmed", async () => {
    const installed = await installFromRepository();
    const installId = installed.started.installId;
    const next = await repositoryBuild(NEWER, NEWER_VERSION);
    const rebuilt = await build({
      fixture: next,
      remote: refsAt(NEWER),
      request: { kind: "rebuild", installId, costConfirmed: true },
      ids: () => "rebuild-1",
    });
    expect(rebuilt.error).toBeNull();
    // The installed version receives mail at inbox@; the rebuild receives none.
    const row = await env.DB.prepare("SELECT * FROM installs WHERE id = ?1")
      .bind(installId)
      .first<Record<string, unknown> & { manifest_json: string }>();
    const manifest = JSON.parse(row?.manifest_json ?? "{}");
    manifest.catalog.install.emailRouting = { rules: ["inbox"], catchAll: false };
    await env.DB.prepare("UPDATE installs SET manifest_json = ?2 WHERE id = ?1")
      .bind(installId, JSON.stringify(manifest))
      .run();
    // The rule the install set up on its zone, which the update would remove.
    await env.DB.prepare(
      `INSERT INTO resources (id, install_id, kind, binding, name, cf_id, created_at)
       VALUES (?1, ?2, 'email_route', NULL, 'inbox@example.com', ?3, 1)`,
    )
      .bind(
        `${installId}:email_route:rule:inbox@example.com`,
        installId,
        `rule:${"0".repeat(32)}:r1`,
      )
      .run();
    const install = await env.DB.prepare("SELECT * FROM installs WHERE id = ?1")
      .bind(installId)
      .first();
    const needs = await sourceUpdateNeeds(
      env.DB,
      install as Parameters<typeof sourceUpdateNeeds>[1],
      next.manifest,
    );
    expect(needs.emailRouting).toContain(
      `Version ${NEWER_VERSION} receives no email: mail to inbox@example.com stops reaching the app.`,
    );

    let params: UpdateJobParams | null = null;
    const deps = {
      db: env.DB,
      createJob: async (id: string, p: UpdateJobParams) => {
        params = p;
        return { id };
      },
      newId: () => "update-job",
    };
    await expect(updateFromSourceBuildCore(deps, { buildId: rebuilt.jobId })).rejects.toThrow(
      "Confirm this change to the app's email to update.",
    );
    expect(params).toBeNull();
    expect(needs.emailRoutingKey).toMatch(/^[0-9a-f]{64}$/);

    // The app's email changes after the review (an earlier update added a rule):
    // the note the admin confirmed is not the one that would apply now.
    await env.DB.prepare(
      `INSERT INTO resources (id, install_id, kind, binding, name, cf_id, created_at)
       VALUES (?1, ?2, 'email_route', NULL, 'alerts@example.com', ?3, 2)`,
    )
      .bind(
        `${installId}:email_route:rule:alerts@example.com`,
        installId,
        `rule:${"0".repeat(32)}:r2`,
      )
      .run();
    manifest.catalog.install.emailRouting = { rules: ["inbox", "alerts"], catchAll: false };
    await env.DB.prepare("UPDATE installs SET manifest_json = ?2 WHERE id = ?1")
      .bind(installId, JSON.stringify(manifest))
      .run();
    await expect(
      updateFromSourceBuildCore(deps, {
        buildId: rebuilt.jobId,
        confirmEmailRouting: needs.emailRoutingKey ?? "",
      }),
    ).rejects.toThrow(
      "The change to the app's email is different now (the app was updated, or its email moved, since this page was loaded); reload the page to review it.",
    );
    expect(params).toBeNull();

    // Reviewed again: the new note's fingerprint starts the update.
    const again = await sourceUpdateNeeds(
      env.DB,
      (await env.DB.prepare("SELECT * FROM installs WHERE id = ?1")
        .bind(installId)
        .first()) as Parameters<typeof sourceUpdateNeeds>[1],
      next.manifest,
    );
    expect(again.emailRouting).toContain("alerts@example.com");
    expect(again.emailRoutingKey).not.toBe(needs.emailRoutingKey);
    const started = await updateFromSourceBuildCore(deps, {
      buildId: rebuilt.jobId,
      confirmEmailRouting: again.emailRoutingKey ?? "",
    });
    expect(started.jobId).toBe("update-job");
    expect(params).not.toBeNull();
  });

  it("refuses a rebuild of an app that comes from the catalog", async () => {
    const r = await installFromRepository();
    await env.DB.prepare("UPDATE installs SET origin = 'catalog' WHERE id = ?1")
      .bind(r.started.installId)
      .run();
    await expect(
      build({
        fixture: await repositoryBuild(NEWER, NEWER_VERSION),
        request: { kind: "rebuild", installId: r.started.installId, costConfirmed: true },
      }),
    ).rejects.toThrow(/updated from the catalog/);
  });
});
