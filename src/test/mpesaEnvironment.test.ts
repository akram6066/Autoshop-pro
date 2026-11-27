/**
 * BE-20 (hotfix): the Daraja environment switch.
 *
 * Unset still means sandbox (no behaviour change for a working setup). A value
 * that is neither "sandbox" nor "production" now fails loudly instead of
 * building a URL from `undefined`. Sandbox inside a production deployment is
 * allowed but logged once per process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SANDBOX = "https://sandbox.safaricom.co.ke";
const LIVE = "https://api.safaricom.co.ke";

const ORIGINAL = { ...process.env };

async function load() {
  vi.resetModules();
  return import("@/lib/mpesa");
}

beforeEach(() => {
  delete process.env.MPESA_ENVIRONMENT;
  delete process.env.VERCEL_ENV;
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("apiBase", () => {
  it("unset means sandbox, with no warning outside production", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { apiBase } = await load();
    expect(apiBase()).toBe(SANDBOX);
    expect(err).not.toHaveBeenCalled();
  });

  it('"sandbox" selects the sandbox and "production" selects the live API', async () => {
    const { apiBase } = await load();
    process.env.MPESA_ENVIRONMENT = "sandbox";
    expect(apiBase()).toBe(SANDBOX);
    process.env.MPESA_ENVIRONMENT = "production";
    expect(apiBase()).toBe(LIVE);
  });

  it.each(["live", "Production", "prod", "", " production"])(
    "refuses the unknown value %j and names the variable",
    async (value) => {
      process.env.MPESA_ENVIRONMENT = value;
      const { apiBase } = await load();
      expect(() => apiBase()).toThrow(/MPESA_ENVIRONMENT must be/);
      expect(() => apiBase()).toThrow(`got "${value}"`);
    },
  );

  it("warns ONCE when the sandbox runs in a production deployment, and still returns the sandbox", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.env.VERCEL_ENV = "production";
    const { apiBase } = await load();
    expect(apiBase()).toBe(SANDBOX);
    expect(apiBase()).toBe(SANDBOX);
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0][0])).toContain("SANDBOX");
    expect(String(err.mock.calls[0][0])).toContain(
      "MPESA_ENVIRONMENT=production",
    );
  });

  it("does not warn for a preview deployment or for live production", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.env.VERCEL_ENV = "preview";
    let mod = await load();
    expect(mod.apiBase()).toBe(SANDBOX);

    process.env.VERCEL_ENV = "production";
    process.env.MPESA_ENVIRONMENT = "production";
    mod = await load();
    expect(mod.apiBase()).toBe(LIVE);
    expect(err).not.toHaveBeenCalled();
  });
});

describe("getDarajaToken uses the selected environment", () => {
  const stubFetch = () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ access_token: "tok", expires_in: "3599" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("asks the live API when MPESA_ENVIRONMENT=production", async () => {
    process.env.MPESA_ENVIRONMENT = "production";
    process.env.MPESA_CONSUMER_KEY = "k";
    process.env.MPESA_CONSUMER_SECRET = "s";
    const fetchMock = stubFetch();
    const { getDarajaToken } = await load();
    await getDarajaToken();
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(
      /^https:\/\/api\.safaricom\.co\.ke\/oauth\//,
    );
  });

  it("a mistyped environment never reaches the network", async () => {
    process.env.MPESA_ENVIRONMENT = "live";
    process.env.MPESA_CONSUMER_KEY = "k";
    process.env.MPESA_CONSUMER_SECRET = "s";
    const fetchMock = stubFetch();
    const { getDarajaToken } = await load();
    await expect(getDarajaToken()).rejects.toThrow(/MPESA_ENVIRONMENT/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
