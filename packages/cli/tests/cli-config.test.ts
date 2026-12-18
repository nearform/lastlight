import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadConfig,
  saveConfig,
  forgetServer,
  listServers,
  useServer,
  matchServer,
  serverPickerOptions,
  resolveTarget,
  saveServerHome,
  resolveServerHome,
  defaultServerHome,
  configPath,
  DEFAULT_URL,
} from "../src/cli-config.js";

let tmpHome: string;
let origHome: string | undefined;
let origUrl: string | undefined;
let origToken: string | undefined;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ll-cli-"));
  origHome = process.env.HOME;
  origUrl = process.env.LASTLIGHT_URL;
  origToken = process.env.LASTLIGHT_TOKEN;
  process.env.HOME = tmpHome;
  delete process.env.LASTLIGHT_URL;
  delete process.env.LASTLIGHT_TOKEN;
});

afterEach(() => {
  if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
  if (origUrl === undefined) delete process.env.LASTLIGHT_URL; else process.env.LASTLIGHT_URL = origUrl;
  if (origToken === undefined) delete process.env.LASTLIGHT_TOKEN; else process.env.LASTLIGHT_TOKEN = origToken;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("cli-config", () => {
  it("round-trips save → load", () => {
    expect(loadConfig()).toBeNull();
    saveConfig({ url: "https://ll.example.com", token: "tok-123" });
    const cfg = loadConfig();
    expect(cfg?.url).toBe("https://ll.example.com");
    expect(cfg?.token).toBe("tok-123");
    expect(cfg?.savedAt).toBeTruthy();
  });

  it("writes the config file mode 0600", () => {
    saveConfig({ url: "https://x", token: "t" });
    const mode = fs.statSync(configPath()).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("logging out of the only server leaves none", () => {
    saveConfig({ url: "https://x", token: "t" });
    expect(forgetServer()).toBe("https://x");
    expect(loadConfig()).toBeNull();
    expect(forgetServer()).toBeNull(); // idempotent
  });

  it("env vars override the saved file", () => {
    saveConfig({ url: "https://saved", token: "saved-tok" });
    process.env.LASTLIGHT_URL = "https://env";
    process.env.LASTLIGHT_TOKEN = "env-tok";
    const t = resolveTarget();
    expect(t.url).toBe("https://env");
    expect(t.token).toBe("env-tok");
  });

  it("explicit override beats env and file", () => {
    process.env.LASTLIGHT_URL = "https://env";
    const t = resolveTarget({ url: "https://flag", token: "flag-tok" });
    expect(t.url).toBe("https://flag");
    expect(t.token).toBe("flag-tok");
  });

  it("saveServerHome persists without clobbering credentials", () => {
    saveConfig({ url: "https://ll.example.com", token: "tok-123" });
    saveServerHome("/home/lastlight/lastlight");
    const cfg = loadConfig();
    expect(cfg?.token).toBe("tok-123"); // creds preserved
    expect(cfg?.serverHome).toBe("/home/lastlight/lastlight");
  });

  it("resolveServerHome: --home > LASTLIGHT_HOME > saved > default", () => {
    expect(resolveServerHome()).toBe(defaultServerHome());
    saveServerHome("/saved/home");
    expect(resolveServerHome()).toBe("/saved/home");
    process.env.LASTLIGHT_HOME = "/env/home";
    expect(resolveServerHome()).toBe("/env/home");
    expect(resolveServerHome("/flag/home")).toBe("/flag/home");
    delete process.env.LASTLIGHT_HOME;
  });

  it("falls back to the default URL and trims trailing slashes", () => {
    const t = resolveTarget();
    expect(t.url).toBe(DEFAULT_URL);
    expect(t.token).toBe("");
    saveConfig({ url: "https://ll.example.com/", token: "t" });
    expect(resolveTarget().url).toBe("https://ll.example.com");
  });
});

describe("cli-config: several servers", () => {
  const labs = "https://lastlight.labs.example.com";
  const drizby = "https://lastlight.drizby.example.com";

  it("a login adds a server and makes it current, keeping the others", () => {
    saveConfig({ url: labs, token: "labs-tok" });
    saveConfig({ url: drizby, token: "drizby-tok" });
    expect(loadConfig()?.url).toBe(drizby);
    expect(listServers().servers.map((s) => [s.url, s.current])).toEqual([
      [labs, false],
      [drizby, true],
    ]);
  });

  it("use switches by URL, host, or a part of the host only one has", () => {
    saveConfig({ url: labs, token: "labs-tok" });
    saveConfig({ url: drizby, token: "drizby-tok" });
    expect(useServer("labs")).toBe(labs);
    expect(resolveTarget()).toMatchObject({ url: labs, token: "labs-tok" });
    expect(useServer("lastlight.drizby.example.com")).toBe(drizby);
    expect(useServer(`${labs}/`)).toBe(labs);
    expect(() => useServer("lastlight")).toThrow(/more than one server/);
    expect(() => useServer("https://elsewhere.example.com")).toThrow(/Not signed in/);
    expect(() => useServer("nearform")).toThrow(/No server you're signed in to matches "nearform"/);
    expect(loadConfig()?.url).toBe(labs); // a failed switch changes nothing
  });

  it("--url picks a remembered server and brings its own token, never another's", () => {
    saveConfig({ url: labs, token: "labs-tok" });
    saveConfig({ url: drizby, token: "drizby-tok" });
    expect(resolveTarget({ url: "labs" })).toMatchObject({ url: labs, token: "labs-tok", remembered: true });
    process.env.LASTLIGHT_URL = "drizby";
    expect(resolveTarget()).toMatchObject({ url: drizby, token: "drizby-tok" });
    // A server we never signed in to gets no token at all.
    expect(resolveTarget({ url: "https://other.example.com" })).toMatchObject({
      url: "https://other.example.com",
      token: "",
      remembered: false,
    });
  });

  it("logout forgets one server and keeps the rest", () => {
    saveConfig({ url: labs, token: "labs-tok" });
    saveConfig({ url: drizby, token: "drizby-tok" });
    expect(forgetServer("labs")).toBe(labs);
    expect(loadConfig()?.url).toBe(drizby); // the current one is untouched
    expect(forgetServer()).toBe(drizby);
    expect(listServers()).toEqual({ current: undefined, servers: [] });
  });

  it("a refreshed token can be saved without switching servers", () => {
    saveConfig({ url: labs, token: "labs-tok" });
    saveConfig({ url: drizby, token: "drizby-tok" });
    saveConfig({ url: labs, token: "labs-new" }, { makeCurrent: false });
    expect(loadConfig()?.url).toBe(drizby);
    expect(resolveTarget({ url: "labs" }).token).toBe("labs-new");
  });

  it("reads the single-server file older CLIs wrote as one current server", () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ url: `${labs}/`, token: "old-tok", savedAt: "2026-12-13T06:14:07.501Z", serverHome: "/srv/ll" }),
    );
    expect(loadConfig()).toEqual({
      url: labs,
      token: "old-tok",
      savedAt: "2026-12-13T06:14:07.501Z",
      serverHome: "/srv/ll",
    });
    // The next save writes the new shape and keeps both the old server and serverHome.
    saveConfig({ url: drizby, token: "drizby-tok" });
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    expect(raw).toMatchObject({ current: drizby, serverHome: "/srv/ll" });
    expect(Object.keys(raw.servers)).toEqual([labs, drizby]);
    // ...mirroring the current server where an older CLI looks for it.
    expect(raw).toMatchObject({ url: drizby, token: "drizby-tok" });
    // A forgotten current server takes its mirror with it.
    forgetServer();
    const after = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    expect(after.url).toBeUndefined();
    expect(after.token).toBeUndefined();
  });

  it("matchServer leaves an unknown URL as given, and rejects a non-URL", () => {
    expect(matchServer([labs], "ll.example.com")).toEqual({ url: "https://ll.example.com", remembered: false });
    expect(() => matchServer([labs], "ftp://x")).toThrow(/not a server URL/);
  });
});

describe("serverPickerOptions (lastlight use, no server named, on a terminal)", () => {
  const ago = (iso: string) => `age-of-${iso}`;

  it("offers every server, the current one preselected and marked", () => {
    const { initialValue, options } = serverPickerOptions(
      [
        { url: "https://lastlight.labs.example.com", savedAt: "t1", current: true },
        { url: "https://lastlight.drizby.com", savedAt: "t2", current: false },
      ],
      ago,
    );
    expect(initialValue).toBe("https://lastlight.labs.example.com");
    expect(options).toEqual([
      { value: "https://lastlight.labs.example.com", label: "https://lastlight.labs.example.com", hint: "current · saved age-of-t1" },
      { value: "https://lastlight.drizby.com", label: "https://lastlight.drizby.com", hint: "saved age-of-t2" },
    ]);
  });

  it("preselects nothing when none is current, and omits an empty hint", () => {
    const { initialValue, options } = serverPickerOptions([{ url: "https://a.example.com", savedAt: "", current: false }], ago);
    expect(initialValue).toBeUndefined();
    expect(options).toEqual([{ value: "https://a.example.com", label: "https://a.example.com" }]);
  });

  it("each value is the URL itself, which useServer accepts", () => {
    const { options } = serverPickerOptions([{ url: "https://a.example.com", savedAt: "x", current: false }], ago);
    expect(options[0]!.value).toBe("https://a.example.com");
  });
});
