import crypto from "node:crypto";
import { now } from "../services/clock";
import type {
  SendRequest,
  SendResult,
  TelnyxClient,
  TelnyxEvent,
  TelnyxMessageRecord,
  TelnyxNumber,
  TelnyxOptOut,
  TelnyxProfile,
} from "./types";

export const SIM_TEST_NUMBER: TelnyxNumber = {
  id: "3104693725243115100",
  phone: "+15555550100",
  status: "active",
  profileId: "00000000-0000-4000-8000-000000000000",
  profileName: "Platform test",
  campaignTcrId: "CEXAMPL",
  campaignStatus: "ASSIGNED",
  tags: ["platform-test"],
  health: null,
};

function event(type: string, payload: Record<string, any>): TelnyxEvent {
  return {
    data: {
      event_type: type,
      id: "sim-evt-" + crypto.randomUUID(),
      occurred_at: now().toISOString(),
      record_type: "event",
      payload,
    },
    meta: { attempt: 1, simulated: true },
  };
}

// Fakes Telnyx: sends get an id, then a fake "sent" and "finalized" event arrive on their own.
// Reads go to the live account when a key exists (so Settings shows the real numbers), else to a fixed fake.
// Numbers in the 555-01xx range fail, like a bad number would.
export class SimulatedTelnyx implements TelnyxClient {
  readonly mode = "simulated" as const;

  constructor(
    private readonly live: TelnyxClient | null,
    private readonly emit: (evt: TelnyxEvent) => Promise<void>,
    private readonly delays = { sent: 200, finalized: 1200 },
  ) {}

  async sendMessage(req: SendRequest): Promise<SendResult> {
    const id = "sim-" + crypto.randomUUID();
    const fail = /^\+1\d{3}555\d{4}$/.test(req.to);
    const parts = Math.max(1, Math.ceil(req.text.length / 160));
    const base = {
      id,
      direction: "outbound",
      type: "SMS",
      from: { phone_number: req.from, carrier: "Telnyx", line_type: "VoIP" },
      text: req.text,
      parts,
      messaging_profile_id: req.profileId ?? SIM_TEST_NUMBER.profileId,
      cost: { amount: (0.0075 * parts).toFixed(4), currency: "USD" },
      errors: [] as unknown[],
    };
    setTimeout(() => {
      void this.emit(
        event("message.sent", {
          ...base,
          sent_at: now().toISOString(),
          to: [{ phone_number: req.to, status: "sent", carrier: "T-Mobile USA", line_type: "Wireless" }],
        }),
      );
    }, this.delays.sent);
    setTimeout(() => {
      void this.emit(
        event("message.finalized", {
          ...base,
          sent_at: now().toISOString(),
          completed_at: now().toISOString(),
          to: [
            {
              phone_number: req.to,
              status: fail ? "delivery_failed" : "delivered",
              carrier: fail ? "" : "T-Mobile USA",
              line_type: fail ? "" : "Wireless",
            },
          ],
          errors: fail ? [{ code: "40001", title: "Not routable", detail: "Simulated failure" }] : [],
        }),
      );
    }, this.delays.finalized);
    return { telnyxId: id, status: "queued", parts, cost: 0.0075 * parts, raw: null };
  }

  // A fake reply from a phone, as if Telnyx had received it.
  async simulateInbound(from: string, to: string, text: string): Promise<string> {
    const id = "sim-in-" + crypto.randomUUID();
    await this.emit(
      event("message.received", {
        id,
        direction: "inbound",
        type: "SMS",
        from: { phone_number: from, carrier: "T-Mobile USA", line_type: "Wireless" },
        to: [{ phone_number: to, status: "webhook_delivered" }],
        text,
        received_at: now().toISOString(),
        messaging_profile_id: SIM_TEST_NUMBER.profileId,
        parts: 1,
        errors: [],
      }),
    );
    return id;
  }

  getMessage(id: string): Promise<unknown> {
    return this.live ? this.live.getMessage(id) : Promise.resolve(null);
  }

  // Simulated texts never reach Telnyx, so its records hold nothing about them.
  async listMessageRecords(): Promise<TelnyxMessageRecord[]> {
    return [];
  }

  listNumbers(): Promise<TelnyxNumber[]> {
    return this.live ? this.live.listNumbers() : Promise.resolve([SIM_TEST_NUMBER]);
  }

  listOptOuts(): Promise<TelnyxOptOut[]> {
    return this.live ? this.live.listOptOuts() : Promise.resolve([]);
  }

  listProfiles(): Promise<TelnyxProfile[]> {
    return this.live
      ? this.live.listProfiles()
      : Promise.resolve([{ id: SIM_TEST_NUMBER.profileId!, name: SIM_TEST_NUMBER.profileName!, webhookUrl: null }]);
  }

  // Simulation never writes to the account.
  async setProfileWebhook(profileId: string, url: string): Promise<TelnyxProfile> {
    return { id: profileId, name: SIM_TEST_NUMBER.profileName!, webhookUrl: url };
  }

  async setCallForwarding(): Promise<void> {}
}
