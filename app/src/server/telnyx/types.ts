import type { TelnyxMode } from "../../shared/types";

export interface SendRequest {
  from: string;
  to: string;
  text: string;
  profileId?: string;
}

export interface SendResult {
  telnyxId: string;
  status: string;
  parts: number | null;
  cost: number | null;
  raw: unknown;
}

export interface TelnyxNumber {
  id: string;
  phone: string;
  status: string | null;
  profileId: string | null;
  profileName: string | null;
  campaignTcrId: string | null;
  campaignStatus: string | null;
  tags: string[];
  health: unknown;
}

export interface TelnyxOptOut {
  ourNumber: string;
  phone: string;
  keyword: string | null;
  at: string;
}

export interface TelnyxProfile {
  id: string;
  name: string;
  webhookUrl: string | null;
}

// One row of Telnyx's own message records (GET /detail_records): what Telnyx handled and charged for one text, in
// or out. It carries no text. `autoresponse` is STOP when Telnyx itself blocked the sender of an inbound text
// (keyword or its AI detection), START when it lifted the block. `fee` is the AI detection charge on an inbound text.
// `ours` is true for an outbound text the platform asked for (it carries the platform's report address); Telnyx's own
// confirmations of STOP and START are outbound records without it.
export interface TelnyxMessageRecord {
  id: string;
  direction: "inbound" | "outbound";
  status: string;
  from: string;
  to: string;
  carrier: string | null;
  network: string | null;
  errors: string[];
  cost: number;
  fee: number;
  parts: number | null;
  createdAt: string;
  sentAt: string | null;
  completedAt: string | null;
  profileId: string | null;
  ours: boolean;
  autoresponse: string | null;
}

// The shape of a Telnyx v2 webhook body (and of our simulated ones).
export interface TelnyxEvent {
  data: {
    event_type: string;
    id: string;
    occurred_at: string;
    record_type?: string;
    payload: Record<string, any>;
  };
  meta?: Record<string, any>;
}

export interface TelnyxClient {
  readonly mode: TelnyxMode;
  sendMessage(req: SendRequest): Promise<SendResult>;
  getMessage(id: string): Promise<unknown>;
  // Telnyx's message records created in [since, until), every profile. Read-only.
  listMessageRecords(since: Date, until: Date): Promise<TelnyxMessageRecord[]>;
  listNumbers(): Promise<TelnyxNumber[]>;
  listOptOuts(): Promise<TelnyxOptOut[]>;
  listProfiles(): Promise<TelnyxProfile[]>;
  setProfileWebhook(profileId: string, url: string): Promise<TelnyxProfile>;
  // Where calls to a number go (null switches forwarding off).
  setCallForwarding(numberId: string, forwardsTo: string | null): Promise<void>;
}
