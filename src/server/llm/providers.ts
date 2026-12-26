import type { ProviderId } from "../../shared/types";

interface Provider {
  id: ProviderId;
  kind: "llm" | "search";
  label: string;
  /** 키를 발급하는 페이지 */
  keyUrl: string;
  /** OpenAI 호환 주소. 세 제공자가 같은 형식을 쓰므로 어댑터는 하나면 된다. */
  base: string;
  /** 도구 호출이 되는 것을 확인한 모델만 둔다. 첫 번째가 기본값이다. */
  models: string[];
}

export const PROVIDERS: Provider[] = [
  {
    id: "gemini", kind: "llm", label: "Gemini",
    keyUrl: "https://aistudio.google.com/apikey",
    base: "https://generativelanguage.googleapis.com/v1beta/openai",
    models: ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  },
  {
    id: "groq", kind: "llm", label: "Groq",
    keyUrl: "https://console.groq.com/keys",
    base: "https://api.groq.com/openai/v1",
    models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile"],
  },
  {
    id: "openai", kind: "llm", label: "OpenAI",
    keyUrl: "https://platform.openai.com/api-keys",
    base: "https://api.openai.com/v1",
    models: ["gpt-5.4-mini"],
  },
  {
    id: "tavily", kind: "search", label: "Tavily",
    keyUrl: "https://app.tavily.com",
    base: "https://api.tavily.com",
    models: [],
  },
];

export function provider(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}
