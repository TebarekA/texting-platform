import type {
  SendRequest,
  SendResult,
  TelnyxClient,
  TelnyxMessageRecord,
  TelnyxNumber,
  TelnyxOptOut,
  TelnyxProfile,
} from "./types";

const BASE = "https://api.telnyx.com/v2";

export class TelnyxError extends Error {
  constructor(
    public status: number,
    public code: string | null,
    public detail: string,
    public body: unknown,
  ) {
    super(`Telnyx ${status}${code ? " " + code : ""}: ${detail}`);
  }
}

// A send whose answer never arrived (the connection dropped, or Telnyx answered with a server error). The text may
// or may not have gone out, so it is never sent again by itself: Telnyx's delivery report or its records settle it.
export class TelnyxUnconfirmed extends Error {
  constructor(public detail: string) {
    super(`No answer from Telnyx: ${detail}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export class LiveTelnyx implements TelnyxClient {
  readonly mode = "live" as const;

  constructor(private readonly apiKey: string) {
    if (!apiKey) throw new Error("TELNYX_API_KEY is not set");
  }

  // Bearer auth, 429 backoff (retry-after), retry on network drops. The key never appears in a URL.
  // `once` is for sending a text: a request that may have reached Telnyx is never repeated (once, a repeat
  // put one text on a phone twice). A dropped connection or a server error then ends as TelnyxUnconfirmed.
  async request(method: string, path: string, body?: unknown, params?: Record<string, string | number>, once = false): Promise<any> {
    const url = new URL(BASE + path);
    if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            accept: "application/json",
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          ...(once ? { signal: AbortSignal.timeout(20000) } : {}),
        });
      } catch (e) {
        if (once) throw new TelnyxUnconfirmed(e instanceof Error ? e.message : String(e));
        if (attempt < 4) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        throw e;
      }
      if (res.status === 429 && attempt < 4 && !once) {
        await sleep(Number(res.headers.get("retry-after") || 2) * 1000);
        continue;
      }
      if (res.status >= 500 && once) throw new TelnyxUnconfirmed(`server error ${res.status}`);
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < 4) {
        await sleep(1500 * (attempt + 1));
        continue;
      }
      const text = await res.text();
      const json = text ? safeJson(text) : null;
      if (!res.ok) {
        const err = json?.errors?.[0];
        throw new TelnyxError(res.status, err?.code ?? null, err?.detail || err?.title || text.slice(0, 200), json);
      }
      return json;
    }
  }

  private async pagesV2(path: string, params: Record<string, string | number> = {}, pageSize = 250, maxPages = 50): Promise<any[]> {
    const out: any[] = [];
    for (let n = 1; n <= maxPages; n++) {
      const body = await this.request("GET", path, undefined, { ...params, "page[number]": n, "page[size]": pageSize });
      out.push(...(body?.data ?? []));
      if (n >= Number(body?.meta?.total_pages ?? 1)) break;
    }
    return out;
  }

  private async pages10dlc(path: string, params: Record<string, string | number> = {}): Promise<any[]> {
    const out: any[] = [];
    for (let n = 1; n <= 50; n++) {
      const body = await this.request("GET", path, undefined, { ...params, page: n, recordsPerPage: 100 });
      const recs: any[] = body?.records ?? [];
      out.push(...recs);
      const total = Number(body?.totalRecords ?? out.length);
      if (!recs.length || out.length >= total) break;
    }
    return out;
  }

  async sendMessage(req: SendRequest): Promise<SendResult> {
    const body: Record<string, unknown> = { from: req.from, to: req.to, text: req.text };
    if (req.profileId) body.messaging_profile_id = req.profileId;
    const res = await this.request("POST", "/messages", body, undefined, true);
    const d = res?.data ?? {};
    return {
      telnyxId: d.id,
      status: d.to?.[0]?.status ?? "queued",
      parts: d.parts ?? null,
      cost: d.cost?.amount != null ? Number(d.cost.amount) : null,
      raw: d,
    };
  }

  async getMessage(id: string): Promise<unknown> {
    const res = await this.request("GET", `/messages/${encodeURIComponent(id)}`);
    return res?.data ?? null;
  }

  // GET /detail_records with record_type messaging (/reports/mdrs does not exist on this account). Telnyx refuses
  // some page sizes on some days, so a refused 250 is asked again as 50.
  async listMessageRecords(since: Date, until: Date): Promise<TelnyxMessageRecord[]> {
    const params = { "filter[record_type]": "messaging", "filter[created_at][gte]": since.toISOString(), "filter[created_at][lt]": until.toISOString() };
    let rows: any[];
    try {
      rows = await this.pagesV2("/detail_records", params, 250, 200);
    } catch (e) {
      if (!(e instanceof TelnyxError) || e.status >= 500) throw e;
      rows = await this.pagesV2("/detail_records", params, 50, 600);
    }
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return rows.map((r) => ({
      id: String(r.id),
      direction: r.direction === "inbound" ? "inbound" : "outbound",
      status: String(r.status ?? ""),
      from: String(r.cli ?? ""),
      to: String(r.cld ?? ""),
      carrier: r.carrier || null,
      network: r.normalized_carrier || null,
      errors: Array.isArray(r.errors) ? r.errors.map((x: unknown) => String(x)) : [],
      cost: num(r.cost),
      fee: num(r.ai_opt_out_classification_fee),
      parts: r.parts != null ? Number(r.parts) : null,
      createdAt: String(r.created_at ?? ""),
      sentAt: r.sent_at || null,
      completedAt: r.completed_at || null,
      profileId: r.profile_id || null,
      ours: Boolean(r.delivery_status_webhook_url),
      autoresponse: r.autoresponse_type ? String(r.autoresponse_type).toUpperCase() : null,
    }));
  }

  async listProfiles(): Promise<TelnyxProfile[]> {
    const rows = await this.pagesV2("/messaging_profiles");
    return rows.map((p) => ({ id: p.id, name: String(p.name ?? "").trim(), webhookUrl: p.webhook_url ?? null }));
  }

  // Where Telnyx delivers this profile's incoming texts and delivery receipts. The same request the first test
  // script made (scripts/telnyx_test.py profile-set-webhook): https only, API version 2, no failover address.
  async setProfileWebhook(profileId: string, url: string): Promise<TelnyxProfile> {
    if (!/^https:\/\//.test(url)) throw new Error("Webhook address must start with https://");
    const res = await this.request("PATCH", `/messaging_profiles/${encodeURIComponent(profileId)}`, { webhook_url: url, webhook_failover_url: "", webhook_api_version: "2" });
    const p = res?.data ?? {};
    return { id: p.id ?? profileId, name: String(p.name ?? "").trim(), webhookUrl: p.webhook_url ?? null };
  }

  // Calls to a texting number forward to the company's phone system. PATCH /phone_numbers/{id}/voice,
  // call_forwarding { call_forwarding_enabled, forwards_to (+E.164), forwarding_type always } per Telnyx's reference.
  async setCallForwarding(numberId: string, forwardsTo: string | null): Promise<void> {
    const call_forwarding = forwardsTo ? { call_forwarding_enabled: true, forwards_to: forwardsTo, forwarding_type: "always" } : { call_forwarding_enabled: false };
    await this.request("PATCH", `/phone_numbers/${encodeURIComponent(numberId)}/voice`, { call_forwarding });
  }

  async listNumbers(): Promise<TelnyxNumber[]> {
    const [nums, mnums, assignments, profiles] = await Promise.all([
      this.pagesV2("/phone_numbers"),
      this.pagesV2("/messaging_phone_numbers"),
      this.pages10dlc("/10dlc/phoneNumberCampaign"),
      this.listProfiles(),
    ]);
    const profileName = new Map(profiles.map((p) => [p.id, p.name]));
    const health = new Map(mnums.map((m) => [m.phone_number, m.health ?? null]));
    const campaign = new Map(assignments.map((a) => [a.phoneNumber, a]));
    return nums.map((n) => {
      const a = campaign.get(n.phone_number);
      return {
        id: String(n.id),
        phone: n.phone_number,
        status: n.status ?? null,
        profileId: n.messaging_profile_id ?? null,
        profileName: n.messaging_profile_id ? (profileName.get(n.messaging_profile_id) ?? n.messaging_profile_name ?? null) : null,
        campaignTcrId: a?.tcrCampaignId ?? null,
        campaignStatus: a?.assignmentStatus ?? null,
        tags: Array.isArray(n.tags) ? n.tags : [],
        health: health.get(n.phone_number) ?? null,
      };
    });
  }

  async listOptOuts(): Promise<TelnyxOptOut[]> {
    const rows = await this.pagesV2("/messaging_optouts", {}, 50);
    return rows.map((r) => ({
      ourNumber: r.from,
      phone: r.to,
      keyword: r.keyword ?? null,
      at: r.created_at,
    }));
  }
}
