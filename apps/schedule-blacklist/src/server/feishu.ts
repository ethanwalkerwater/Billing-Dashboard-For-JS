/** 飞书开放平台客户端（和薪资预警 src/server/feishu/client.ts 同一套重试与报错，多了单条读写和发消息）。 */
import { FeishuApiError } from "./errors";

const ORIGIN = "https://open.feishu.cn";

export interface FeishuRecord {
  record_id: string;
  fields: Record<string, unknown>;
}

export interface FeishuField {
  field_id: string;
  field_name: string;
  type: number;
  property?: { options?: Array<{ name: string }> } | null;
}

interface Page<T> {
  items?: T[];
  has_more?: boolean;
  page_token?: string;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class FeishuClient {
  private token?: { value: string; expiresAt: number };

  constructor(private readonly options: { appId: string; appSecret: string; fetchImpl?: typeof fetch }) {}

  private get fetch() {
    return this.options.fetchImpl ?? fetch;
  }

  private async tenantToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const response = await this.fetch(`${ORIGIN}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: this.options.appId, app_secret: this.options.appSecret }),
    });
    const body = (await response.json()) as { code: number; msg: string; tenant_access_token?: string; expire?: number };
    if (!response.ok || body.code !== 0 || !body.tenant_access_token) throw new FeishuApiError(`飞书鉴权失败：${body.msg || `HTTP ${response.status}`}`, { code: body.code });
    this.token = { value: body.tenant_access_token, expiresAt: Date.now() + Math.max(60, body.expire ?? 7200) * 1000 };
    return this.token.value;
  }

  async request<T>(path: string, init: RequestInit = {}, attempt = 0): Promise<T> {
    const token = await this.tenantToken();
    let response: Response;
    try {
      response = await this.fetch(`${ORIGIN}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8", ...init.headers },
      });
    } catch (error) {
      if (attempt < 3) {
        await delay(250 * 2 ** attempt);
        return this.request(path, init, attempt + 1);
      }
      throw new FeishuApiError("无法连接飞书开放平台，请稍后重试", { cause: error });
    }
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      await delay(250 * 2 ** attempt);
      return this.request(path, init, attempt + 1);
    }
    const body = (await response.json()) as { code: number; msg: string; data?: T };
    // 1254291：同一张多维表格并发写冲突（可能随 HTTP 200 返回），退避后重试
    if (body.code === 1254291 && attempt < 3) {
      await delay(400 * 2 ** attempt);
      return this.request(path, init, attempt + 1);
    }
    if (!response.ok || body.code !== 0) {
      throw new FeishuApiError(`飞书接口失败：${body.msg || `HTTP ${response.status}`}`, { code: body.code, status: response.status, requestId: response.headers.get("x-tt-logid") ?? undefined });
    }
    return (body.data ?? {}) as T;
  }

  private table(appToken: string, tableId: string) {
    return `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}`;
  }

  private async paged<T>(fetchPage: (pageToken?: string) => Promise<Page<T>>): Promise<T[]> {
    const items: T[] = [];
    let pageToken: string | undefined;
    do {
      const page = await fetchPage(pageToken);
      items.push(...(page.items ?? []));
      pageToken = page.has_more ? page.page_token : undefined;
      if (page.has_more && !pageToken) throw new FeishuApiError("飞书分页响应声明还有数据，但没有返回下一页游标");
    } while (pageToken);
    return items;
  }

  listRecords(input: { appToken: string; tableId: string; fieldNames?: readonly string[] }): Promise<FeishuRecord[]> {
    return this.paged((pageToken) => {
      const search = new URLSearchParams({ page_size: "500" });
      if (pageToken) search.set("page_token", pageToken);
      // 飞书要求 field_names 是 JSON 数组字符串
      if (input.fieldNames?.length) search.set("field_names", JSON.stringify(input.fieldNames));
      return this.request<Page<FeishuRecord>>(`${this.table(input.appToken, input.tableId)}/records?${search}`);
    });
  }

  /** 查询记录接口：关联字段只给 {link_record_ids}，公式列是 {type, value} */
  searchRecords(input: { appToken: string; tableId: string; fieldNames: readonly string[]; filter: unknown }): Promise<FeishuRecord[]> {
    return this.paged((pageToken) => {
      const search = new URLSearchParams({ page_size: "500" });
      if (pageToken) search.set("page_token", pageToken);
      return this.request<Page<FeishuRecord>>(`${this.table(input.appToken, input.tableId)}/records/search?${search}`, {
        method: "POST",
        body: JSON.stringify({ field_names: input.fieldNames, filter: input.filter, automatic_fields: false }),
      });
    });
  }

  /** 一次最多 100 条；没权限读的（forbidden）和已删除的（absent）单独返回，不能静默丢掉 */
  async batchGetRecords(input: { appToken: string; tableId: string; recordIds: string[] }): Promise<{ records: FeishuRecord[]; forbidden: string[]; absent: string[] }> {
    const out = { records: [] as FeishuRecord[], forbidden: [] as string[], absent: [] as string[] };
    for (let i = 0; i < input.recordIds.length; i += 100) {
      const data = await this.request<{ records?: FeishuRecord[]; forbidden_record_ids?: string[]; absent_record_ids?: string[] }>(`${this.table(input.appToken, input.tableId)}/records/batch_get`, {
        method: "POST",
        body: JSON.stringify({ record_ids: input.recordIds.slice(i, i + 100) }),
      });
      out.records.push(...(data.records ?? []));
      out.forbidden.push(...(data.forbidden_record_ids ?? []));
      out.absent.push(...(data.absent_record_ids ?? []));
    }
    return out;
  }

  async createRecord(input: { appToken: string; tableId: string; fields: Record<string, unknown>; clientToken?: string }): Promise<FeishuRecord> {
    const query = input.clientToken ? `?client_token=${encodeURIComponent(input.clientToken)}` : "";
    const data = await this.request<{ record: FeishuRecord }>(`${this.table(input.appToken, input.tableId)}/records${query}`, {
      method: "POST",
      body: JSON.stringify({ fields: input.fields }),
    });
    return data.record;
  }

  async batchCreateRecords(input: { appToken: string; tableId: string; records: Array<Record<string, unknown>>; clientToken?: string }): Promise<FeishuRecord[]> {
    const query = input.clientToken ? `?client_token=${encodeURIComponent(input.clientToken)}` : "";
    const data = await this.request<{ records?: FeishuRecord[] }>(`${this.table(input.appToken, input.tableId)}/records/batch_create${query}`, {
      method: "POST",
      body: JSON.stringify({ records: input.records.map((fields) => ({ fields })) }),
    });
    return data.records ?? [];
  }

  async batchUpdateRecords(input: { appToken: string; tableId: string; records: Array<{ record_id: string; fields: Record<string, unknown> }> }): Promise<void> {
    await this.request(`${this.table(input.appToken, input.tableId)}/records/batch_update`, { method: "POST", body: JSON.stringify({ records: input.records }) });
  }

  async updateRecord(input: { appToken: string; tableId: string; recordId: string; fields: Record<string, unknown> }): Promise<void> {
    await this.request(`${this.table(input.appToken, input.tableId)}/records/${encodeURIComponent(input.recordId)}`, { method: "PUT", body: JSON.stringify({ fields: input.fields }) });
  }

  async deleteRecord(input: { appToken: string; tableId: string; recordId: string }): Promise<void> {
    await this.request(`${this.table(input.appToken, input.tableId)}/records/${encodeURIComponent(input.recordId)}`, { method: "DELETE" });
  }

  listFields(input: { appToken: string; tableId: string }): Promise<FeishuField[]> {
    return this.paged((pageToken) => {
      const search = new URLSearchParams({ page_size: "100" });
      if (pageToken) search.set("page_token", pageToken);
      return this.request<Page<FeishuField>>(`${this.table(input.appToken, input.tableId)}/fields?${search}`);
    });
  }

  /**
   * uuid：飞书对同一个 uuid 1 小时内只发一次（最长 50 字符），用来挡事件重推。
   * 自己做重试：只要有一次是网络断在半路（不知道发没发出去），最后就算被拒也报「结果未知」（不带错误码），调用方不会当拒发重发。
   */
  async sendCard(input: { chatId: string; card: Record<string, unknown>; uuid: string }): Promise<void> {
    const init = { method: "POST", body: JSON.stringify({ receive_id: input.chatId, msg_type: "interactive", content: JSON.stringify(input.card), uuid: input.uuid }) };
    let uncertain = false;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.request(`/open-apis/im/v1/messages?receive_id_type=chat_id`, init, 3); // attempt=3：关掉 request 自带的重试
        return;
      } catch (error) {
        const code = error instanceof FeishuApiError ? error.code : undefined;
        if (typeof code !== "number" || ((error as FeishuApiError).status ?? 0) >= 500) uncertain = true;
        if (attempt >= 2 || (typeof code === "number" && code !== 99991400)) {
          if (uncertain && typeof code === "number") throw new FeishuApiError(`发送结果未知（之前有一次网络中断）：${(error as Error).message}`);
          throw error;
        }
        await delay(300 * 2 ** attempt);
      }
    }
  }

  /** 私信一句话（提醒待核对时通知开发） */
  async sendText(input: { openId: string; text: string }): Promise<void> {
    await this.request(`/open-apis/im/v1/messages?receive_id_type=open_id`, {
      method: "POST",
      body: JSON.stringify({ receive_id: input.openId, msg_type: "text", content: JSON.stringify({ text: input.text }) }),
    });
  }
}
