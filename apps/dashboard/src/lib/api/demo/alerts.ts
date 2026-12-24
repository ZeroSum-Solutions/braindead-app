/** The demo's alerts (approvals.md A-18): off until a test offers a key, because nothing here can send one. */
import * as C from "@zs/contracts";
import type { WriteOptions } from "../types";
import * as S from "./shared";

export interface DemoAlertControls { offerAlerts(publicKey: string | null): void }
export function createDemoAlerts(ctx: S.DemoCtx) {
  let publicKey: string | null = null;
  const devices = new Map<string, C.AlertDevice>();
  return {
    offerAlerts(next: string | null) { publicKey = next; },
    async getAlerts(): Promise<C.AlertStatus> { await S.ensureOwner(ctx); return { publicKey, devices: S.clone([...devices.values()]) }; },
    async addAlertDevice(input: C.AlertSubscription, opts: WriteOptions): Promise<C.AlertDevice> {
      await S.ensureOwner(ctx);
      const { endpoint } = S.parseWith(C.alertSubscriptionSchema, input);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)));
      const fingerprint = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
      return ctx.idempotent("alert.device.add", { fingerprint }, opts, () => {
        if (publicKey === null) throw S.notFound();
        const device = [...devices.values()].find((d) => d.fingerprint === fingerprint)
          ?? { id: ctx.newId(), fingerprint, enabledAt: ctx.now().toISOString() };
        devices.set(device.id, device);
        return S.clone(device);
      });
    },
    async removeAlertDevice(deviceId: string, opts: WriteOptions): Promise<void> {
      await S.ensureOwner(ctx);
      return ctx.idempotent("alert.device.remove", { deviceId }, opts, () => { devices.delete(deviceId); });
    },
  };
}
