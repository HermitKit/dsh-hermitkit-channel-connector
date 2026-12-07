import QRCode from "qrcode";
import {
  createHermitKitClient,
  listIndexedHermitKitAccountIds,
  loadHermitKitAccount,
  type HermitKitClient,
  type HermitKitLoginStatus,
} from "@hermitkit/hermitkit-channel-sdk";
import type { BindingStore } from "./binding-store.js";
import type { HermitKitAccountStatus } from "./types.js";

interface VerifyWaiter {
  readonly resolve: (code: string) => void;
  readonly reject: (error: Error) => void;
}

interface LoginAttempt {
  readonly id: symbol;
  readonly abort: AbortController;
  readonly client: HermitKitClient;
  status: HermitKitAccountStatus;
  verify?: VerifyWaiter;
  task?: Promise<void>;
}

export interface LoginManagerOptions {
  readonly baseUrl: string;
  readonly appBaseUrl?: string;
  readonly stateDir?: string;
  readonly botAgent: string;
  readonly loginTimeoutMs: number;
}

/** Distinguishes a failed remote notification from a local storage/runtime error. */
export class LogoutNotificationError extends Error {
  override readonly name = "LogoutNotificationError";

  constructor(error: unknown) {
    super(errorMessage(error, "通知服务端解绑失败。"), { cause: error });
  }
}

/** Owns the one account-level QR and verification-code state machine. */
export class LoginManager {
  private attempt?: LoginAttempt;
  private disposed = false;
  private unbinding?: Promise<HermitKitAccountStatus>;

  constructor(
    private readonly bindings: BindingStore,
    private readonly options: LoginManagerOptions,
    private readonly onBindingsChanged: () => Promise<void>,
    private readonly runtimeStatus: () => HermitKitAccountStatus,
    private readonly onError: (error: unknown) => void,
    private readonly onBound: () => Promise<void> = async () => {},
  ) {}

  status(): HermitKitAccountStatus {
    if (this.attempt !== undefined) return this.attempt.status;
    return this.runtimeStatus();
  }

  /** Fetch and render one fresh QR for the account. */
  async begin(): Promise<HermitKitAccountStatus> {
    this.assertActive();
    if (this.unbinding !== undefined) throw new Error("正在解绑账号，请稍后重试。");
    this.cancel("新的登录已开始");
    const client = this.createClient();
    const attempt: LoginAttempt = {
      id: Symbol("hermitkit-login"),
      abort: new AbortController(),
      client,
      status: { phase: "starting" },
    };
    this.attempt = attempt;
    const started = await client.loginWithQrStart({ force: true, multisession: true, source: "dsh" });
    if (!started.qrcodeUrl) {
      attempt.status = { phase: "error", error: started.message };
      return attempt.status;
    }
    await this.updateQr(attempt, started.qrcodeUrl);
    attempt.task = this.wait(attempt, started.sessionKey);
    void attempt.task.catch((error) => {
      this.onError(error);
      if (this.current(attempt)) attempt.status = {
        ...(attempt.status.accountId === undefined ? {} : attempt.status),
        phase: "error", error: errorMessage(error, "扫码登录失败。"),
      };
    });
    return attempt.status;
  }

  submitVerifyCode(code: string): HermitKitAccountStatus {
    const attempt = this.attempt;
    const value = code.trim();
    if (attempt?.verify === undefined || !/^\d{1,16}$/u.test(value)) {
      throw new Error("当前没有等待输入的有效数字验证码。");
    }
    const waiter = attempt.verify;
    attempt.verify = undefined;
    waiter.resolve(value);
    return attempt.status;
  }

  async unbind(options: { readonly force?: boolean } = {}): Promise<HermitKitAccountStatus> {
    this.assertActive();
    if (this.unbinding !== undefined) return this.unbinding;
    const task = this.unbindNow(options.force === true);
    this.unbinding = task;
    try {
      return await task;
    } finally {
      if (this.unbinding === task) this.unbinding = undefined;
    }
  }

  private async unbindNow(force: boolean): Promise<HermitKitAccountStatus> {
    const attempt = this.attempt;
    this.cancel("账号正在解绑");
    // A scan may already be committing its binding. Drain that write before logging it out.
    if (attempt?.task !== undefined) await Promise.allSettled([attempt.task]);
    const binding = this.bindings.get();
    if (binding !== undefined && !force) {
      try {
        await this.createClient(binding.accountId).logout(binding.userId || undefined);
      } catch (error) {
        throw new LogoutNotificationError(error);
      }
    }
    await this.bindings.unbind();
    await this.onBindingsChanged();
    return { phase: "idle" };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const attempt = this.attempt;
    this.attempt = undefined;
    attempt?.abort.abort();
    attempt?.verify?.reject(new Error("插件已停止"));
    await Promise.allSettled([attempt?.task, this.unbinding]);
  }

  private async wait(attempt: LoginAttempt, sessionKey: string): Promise<void> {
    const result = await attempt.client.loginWithQrWait(sessionKey, {
      timeoutMs: this.options.loginTimeoutMs,
      abortSignal: attempt.abort.signal,
      onQrCode: (url) => this.updateQr(attempt, url),
      onStatus: (status) => this.updateProtocolStatus(attempt, status),
      onVerifyCode: () => this.waitForVerifyCode(attempt),
    });
    if (!this.current(attempt)) return;
    if (!result.connected && !result.alreadyConnected) {
      attempt.status = { phase: "expired", error: result.message };
      return;
    }

    const accountId = this.resolveAccountId(attempt.client, result.accountId);
    const binding = {
      accountId,
      userId: result.userId ?? loadHermitKitAccount(accountId)?.userId ?? "",
      boundAt: Math.max(Date.now(), (this.bindings.get()?.boundAt ?? 0) + 1),
    };
    await this.bindings.bind(binding);
    if (!this.current(attempt)) return;
    // The durable binding is ready even while the previous monitor drains.
    attempt.status = { ...binding, phase: "offline" };
    await this.onBindingsChanged();
    if (!this.current(attempt)) return;
    await this.onBound();
    if (!this.current(attempt)) return;
    this.attempt = undefined;
  }

  private resolveAccountId(client: HermitKitClient, accountId: string | undefined): string {
    if (accountId && client.configured && client.accountId !== "default") return client.accountId;
    const selected = listIndexedHermitKitAccountIds()
      .filter((id) => Boolean(loadHermitKitAccount(id)?.token))
      .at(-1);
    if (selected === undefined) {
      throw new Error("服务端报告账号已连接，但无法确定对应本地账号；请清理旧登录后重试。");
    }
    const account = this.createClient(selected);
    if (!account.configured) throw new Error("已连接账号缺少本地登录凭据，请重新扫码。");
    return selected;
  }

  private createClient(accountId?: string): HermitKitClient {
    return createHermitKitClient({
      ...(accountId === undefined ? {} : { accountId }),
      baseUrl: this.options.baseUrl,
      ...(this.options.appBaseUrl ? { appBaseUrl: this.options.appBaseUrl } : {}),
      ...(this.options.stateDir ? { stateDir: this.options.stateDir } : {}),
      botAgent: this.options.botAgent,
    });
  }

  private async updateQr(attempt: LoginAttempt, url: string): Promise<void> {
    const qrImage = await QRCode.toDataURL(url, { width: 320, margin: 1, errorCorrectionLevel: "M" });
    if (!this.current(attempt)) return;
    attempt.status = { phase: "qr", qrImage, qrUrl: url };
  }

  private updateProtocolStatus(attempt: LoginAttempt, status: HermitKitLoginStatus): void {
    if (!this.current(attempt)) return;
    if (status === "scaned" || status === "scaned_but_redirect" || status === "binded_redirect") {
      attempt.status = { phase: "scanned" };
    } else if (status === "expired" || status === "verify_code_blocked") {
      attempt.status = { phase: "expired" };
    }
  }

  private waitForVerifyCode(attempt: LoginAttempt): Promise<string> {
    attempt.verify?.reject(new Error("验证码请求已更新"));
    attempt.status = { phase: "verify-code", verifyRetry: attempt.verify !== undefined };
    return new Promise<string>((resolve, reject) => {
      attempt.verify = { resolve, reject };
    });
  }

  private cancel(reason: string): void {
    const attempt = this.attempt;
    if (attempt === undefined) return;
    this.attempt = undefined;
    attempt.abort.abort();
    attempt.verify?.reject(new Error(reason));
  }

  private current(attempt: LoginAttempt): boolean {
    return !this.disposed && this.attempt?.id === attempt.id;
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("登录管理器已经停止。");
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}
