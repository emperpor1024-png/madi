import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { whenSignedOut } from "./api";
import { ChatView } from "./chat";
import { JobsPage, RunsPage } from "./jobs";
import { Login, takeLink } from "./login";
import { ListPage, MemoriesPage, NotesPage } from "./pages";
import { SettingsPage } from "./settings";
import { TodosPage } from "./todos";
import "./style.css";

// 로그인 여부만 기억한다. 토큰은 HttpOnly 쿠키에 있어 여기서 볼 수 없다.
const FLAG = "madi-signed-in";

const arrived = takeLink();

function App() {
  const [link, setLink] = useState(arrived);
  const [route, setRoute] = useState(location.hash.slice(1) || "/");
  const [signedIn, setSignedIn] = useState(localStorage.getItem(FLAG) === "1");

  function change(value: boolean) {
    if (value) localStorage.setItem(FLAG, "1");
    else localStorage.removeItem(FLAG);
    setSignedIn(value);
  }

  useEffect(() => {
    whenSignedOut(() => change(false));
    const onHash = () => setRoute(location.hash.slice(1) || "/");
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);

  if (link || !signedIn) return <Login link={link} onDone={() => { setLink(null); change(true); }} />;
  if (route === "/list") return <ListPage />;
  if (route === "/todos") return <TodosPage />;
  if (route === "/notes") return <NotesPage />;
  if (route === "/jobs") return <JobsPage />;
  if (route === "/runs") return <RunsPage />;
  if (route === "/memories") return <MemoriesPage />;
  if (route.split("?")[0] === "/settings") return <SettingsPage onSignedOut={() => change(false)} />;
  return <ChatView listen={route === "/listen"} chatId={route.startsWith("/c/") ? route.slice(3) : undefined} />;
}

if (location.search) history.replaceState(null, "", `/${location.hash}`);
render(<App />, document.getElementById("app")!);
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  void navigator.serviceWorker.register("/sw.js");
  // iPhone은 앱을 닫아도 뒤에 살려 두었다가 옛 화면을 그대로 보여 준다. 열거나 돌아왔을 때 새 판이 있으면 바꾼다.
  const update = async () => {
    if (document.visibilityState !== "visible") return;
    const html = await fetch("/", { cache: "no-store" }).then((r) => (r.ok ? r.text() : "")).catch(() => "");
    const mine = import.meta.url.split("/").pop()!;
    const next = /\/assets\/(index-[^"]+\.js)/.exec(html)?.[1];
    const busy = document.querySelector(".talk") || [...document.querySelectorAll("textarea")].some((t) => t.value);
    // 저장된 옛 화면이 다시 나와도 끝없이 새로 열지 않게, 판마다 한 번만 한다.
    if (!next || next === mine || busy || sessionStorage.getItem("madi-next") === next) return;
    sessionStorage.setItem("madi-next", next);
    location.replace(`/?new=${next}${location.hash}`);
  };
  document.addEventListener("visibilitychange", update);
  void update();
  // 알림을 눌렀다. 이미 그 대화를 보고 있으면 새 글이 보이도록 다시 읽는다.
  navigator.serviceWorker.addEventListener("message", ({ data }) => {
    const hash = String(data.open).split("#")[1] ?? "/";
    if (location.hash.slice(1) === hash) location.reload();
    else location.hash = hash;
  });
}
