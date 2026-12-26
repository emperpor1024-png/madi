import type { ProviderId, ProviderState } from "../../shared/types";
import { decrypt, encrypt } from "../lib/crypto";
import type { Db } from "../lib/db";
import type { Env } from "../lib/env";
import { UserError } from "../lib/errors";
import type { LlmTarget } from "./client";
import { PROVIDERS, provider } from "./providers";

interface SecretRow {
  provider: ProviderId;
  ciphertext: string;
  iv: string;
  model: string | null;
  active: boolean;
}

/** 저장한 키를 다루는 유일한 곳. 화면으로는 저장 여부만 나간다. */
export class KeyStore {
  constructor(
    private readonly env: Env,
    private readonly server: Db,
    private readonly userId: string,
  ) {}

  async list(): Promise<ProviderState[]> {
    const rows = await this.server.select<Pick<SecretRow, "provider" | "model" | "active">>("secrets", {
      select: "provider,model,active", user_id: `eq.${this.userId}`,
    });
    return PROVIDERS.map(({ base: _, ...info }) => {
      const row = rows.find((r) => r.provider === info.id);
      return { ...info, saved: !!row, active: row?.active ?? false, model: row?.model ?? null };
    });
  }

  async reveal(id: ProviderId): Promise<string | null> {
    const [row] = await this.server.select<SecretRow>("secrets", {
      user_id: `eq.${this.userId}`, provider: `eq.${id}`,
    });
    return row ? this.open(row) : null;
  }

  /** 고른 AI가 맨 앞이고, 키를 저장해 둔 나머지가 대신 쓸 순서로 뒤따른다. */
  async llms(): Promise<LlmTarget[]> {
    const rows = await this.server.select<SecretRow>("secrets", { user_id: `eq.${this.userId}`, order: "active.desc" });
    const llms = rows.filter((row) => provider(row.provider)?.kind === "llm");
    if (!llms.length) throw new UserError("설정에서 AI 키를 먼저 넣어 주세요.");
    return Promise.all(llms.map(async (row) => {
      const { base, label, models } = provider(row.provider)!;
      return { base, label, model: row.model ?? models[0]!, key: await this.open(row) };
    }));
  }

  async save(id: ProviderId, key: string): Promise<void> {
    const info = provider(id)!;
    await checkKey(info.base, info.kind, key);
    const others = await this.list();
    const sealed = await encrypt(this.env.MASTER_KEY, key, this.context(id));
    const existing = others.find((p) => p.id === id)!;
    await this.server.insert("secrets", {
      user_id: this.userId, provider: id, ...sealed,
      model: existing.model ?? info.models[0] ?? null,
      active: existing.active || (info.kind === "llm" && !others.some((p) => p.active)),
      updated_at: new Date().toISOString(),
    }, "user_id,provider");
  }

  async choose(id: ProviderId, model: string): Promise<void> {
    if (!provider(id)?.models.includes(model)) throw new UserError("고를 수 없는 모델입니다.");
    const mine = `eq.${this.userId}`;
    const chosen = await this.server.update("secrets", { user_id: mine, provider: `eq.${id}` }, { model, active: true });
    if (!chosen.length) throw new UserError("이 서비스의 키를 먼저 저장해 주세요.");
    await this.server.update("secrets", { user_id: mine, provider: `neq.${id}` }, { active: false });
  }

  async remove(id: ProviderId): Promise<void> {
    const [removed] = await this.server.delete<SecretRow>("secrets", {
      user_id: `eq.${this.userId}`, provider: `eq.${id}`,
    });
    if (!removed?.active) return;
    const next = (await this.list()).find((p) => p.saved && p.kind === "llm");
    if (next) await this.choose(next.id, next.model ?? next.models[0]!);
  }

  private context(id: ProviderId) {
    return `${this.userId}:${id}`;
  }

  private async open(row: SecretRow): Promise<string> {
    try {
      return await decrypt(this.env.MASTER_KEY, row, this.context(row.provider));
    } catch {
      throw new UserError("저장된 키를 열 수 없습니다. 설정에서 키를 다시 넣어 주세요.");
    }
  }
}

async function checkKey(base: string, kind: "llm" | "search", key: string) {
  const response = await fetch(`${base}${kind === "llm" ? "/models" : "/usage"}`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!response) throw new UserError("키를 확인하지 못했습니다. 잠시 후 다시 해 주세요.", 502);
  if (response.ok) return;
  if (response.status === 429 || response.status >= 500) throw new UserError("서비스가 응답하지 않아 키를 확인하지 못했습니다. 잠시 후 다시 해 주세요.", 502);
  // Gemini는 잘못된 키에 400을 돌려준다.
  if ([400, 401, 403].includes(response.status)) {
    throw new UserError("서비스가 이 키를 거절했습니다. 빠진 글자가 없는지 확인해 주세요.");
  }
  throw new UserError(`키를 확인하지 못했습니다. (응답 ${response.status})`, 502);
}
