/**
 * Starts a Firefox of its own (a fresh profile, not the one somebody browses with) and steers it through Marionette,
 * the remote control that is built into Firefox: https://firefox-source-docs.mozilla.org/testing/marionette/
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/* Nothing here changes how a page works. It leaves out what one page with a game has no use for, to save memory, and
   draws the window once a second: the game waits for the screen, not the other way round. */
const PREFS = {
  "marionette.port": 0, // any free one; Firefox writes it in the profile
  "layout.frame_rate": 1,
  "dom.min_background_timeout_value": 4,
  "dom.ipc.processCount": 1,
  "dom.ipc.processPrelaunch.enabled": false,
  "network.process.enabled": false,
  "media.rdd-process.enabled": false,
  "media.utility-process.enabled": false,
  "extensions.webextensions.remote": false,
  "javascript.options.mem.nursery.max_kb": 4096,
  "browser.cache.disk.enable": false,
  "browser.cache.memory.capacity": 4096,
  "browser.sessionhistory.max_total_viewers": 0,
  "browser.sessionstore.interval": 3600000,
  "browser.startup.page": 0,
  "browser.aboutwelcome.enabled": false,
  "browser.shell.checkDefaultBrowser": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "app.update.enabled": false,
};

export class Firefox {
  readonly profile: string;
  readonly #process;
  #line!: Socket;
  #asked = 0;
  readonly #waiting = new Map<number, { done: (value: any) => void; failed: (error: Error) => void }>();

  private constructor(profile: string, show: boolean, prefs: object, env: Record<string, string>) {
    this.profile = profile;
    rmSync(profile, { recursive: true, force: true });
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "user.js"), Object.entries({ ...PREFS, ...prefs }).map(([name, value]) => `user_pref("${name}", ${JSON.stringify(value)});\n`).join(""));
    const how = ["--marionette", "--remote-allow-system-access", "--no-remote", "--new-instance", "--profile", profile];
    this.#process = spawn("firefox", show ? how : ["--headless", ...how], { stdio: "ignore", env: { ...process.env, ...env } });
    this.#process.on("error", () => {}); // there is no Firefox: start() says so
  }

  static async start(profile: string, show = false, prefs: object = {}, env: Record<string, string> = {}): Promise<Firefox> {
    const firefox = new Firefox(profile, show, prefs, env), written = join(profile, "MarionetteActivePort");
    try {
      for (const end = Date.now() + 60_000; !firefox.#line; await sleep(200)) {
        if (Date.now() > end || firefox.#process.exitCode !== null) throw new Error("Firefox doesn't start");
        const port = existsSync(written) ? Number(readFileSync(written, "utf8")) : 0;
        if (port) await firefox.#connect(port).catch(() => {});
      }
      await firefox.call("WebDriver:NewSession");
      await firefox.call("WebDriver:SetTimeouts", { script: 24 * 3600 * 1000 }); // a script plays a whole game
      return firefox;
    } catch (error) {
      firefox.stop();
      throw error;
    }
  }

  /* Messages are JSON with their length in front: 27:[0,1,"WebDriver:NewSession"] */
  #connect(port: number): Promise<void> {
    return new Promise((done, failed) => {
      const line = connect(port, "127.0.0.1", () => ((this.#line = line), done()));
      let got = Buffer.alloc(0);
      line.setNoDelay(true);
      line.on("error", failed);
      line.on("close", () => {
        for (const { failed } of this.#waiting.values()) failed(new Error("Firefox has gone"));
        this.#waiting.clear();
      });
      line.on("data", (data) => {
        got = Buffer.concat([got, data]);
        for (let colon; (colon = got.indexOf(":")) > 0; ) {
          const end = colon + 1 + Number(got.subarray(0, colon));
          if (got.length < end) return;
          const message = JSON.parse(got.subarray(colon + 1, end).toString());
          got = got.subarray(end);
          if (!Array.isArray(message)) continue; // it introduces itself first
          const [, id, error, result] = message, asked = this.#waiting.get(id);
          this.#waiting.delete(id);
          if (error) asked?.failed(new Error(`${error.error}: ${error.message}`));
          else asked?.done(result);
        }
      });
    });
  }

  call(name: string, options: object = {}): Promise<any> {
    return new Promise((done, failed) => {
      const id = ++this.#asked, message = JSON.stringify([0, id, name, options]);
      this.#waiting.set(id, { done, failed });
      this.#line.write(`${Buffer.byteLength(message)}:${message}`);
    });
  }

  open(url: string): Promise<void> {
    return this.call("WebDriver:Navigate", { url });
  }

  /** Runs a script in the page. It ends by calling its last argument, with the answer. */
  async run(script: string, ...args: unknown[]): Promise<any> {
    return (await this.call("WebDriver:ExecuteAsyncScript", { script, args })).value;
  }

  /** The same with the browser's own rights, which pressing real keys needs. */
  async runAsBrowser(script: string, ...args: unknown[]): Promise<any> {
    return (await this.call("WebDriver:ExecuteAsyncScript", { script, args, sandbox: "system" })).value;
  }

  /** A real mouse click, as soon as the button is there and nothing covers it. */
  async click(css: string): Promise<void> {
    for (const end = Date.now() + 10_000; ; await sleep(100))
      try {
        const found = await this.call("WebDriver:FindElement", { using: "css selector", value: css });
        return await this.call("WebDriver:ElementClick", { id: Object.values(found.value)[0] });
      } catch (error) {
        if (Date.now() > end) throw error;
      }
  }

  async screenshot(): Promise<Buffer> {
    return Buffer.from((await this.call("WebDriver:TakeScreenshot", { full: false })).value, "base64");
  }

  /** Lets it write everything down that it still has in memory, and waits until it is gone. */
  async quit(): Promise<void> {
    const gone = new Promise((done) => this.#process.once("exit", done));
    this.call("Marionette:Quit", { flags: ["eAttemptQuit"] }).catch(() => {});
    await Promise.race([gone, sleep(20_000)]);
    this.stop();
  }

  stop(): void {
    this.#line?.destroy();
    if (this.#process.exitCode === null) this.#process.kill();
  }
}
