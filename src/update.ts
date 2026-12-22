import { invoke } from "@tauri-apps/api/core";

// Pointing at a newer release (see update.rs). Off until the operator turns it
// on, because it contacts GitHub.
const KEY = "ferrule-update-check";

export const checksAtLaunch = () => localStorage.getItem(KEY) === "on";

export function toggleLaunchCheck(): boolean {
  const on = !checksAtLaunch();
  localStorage.setItem(KEY, on ? "on" : "off");
  return on;
}

export async function checkForUpdate(status: (m: string) => void, quiet = false) {
  const btn = document.getElementById("sbUpdate") as HTMLButtonElement;
  try {
    if (!quiet) status("Checking for updates…");
    const version = await invoke<string | null>("update_check");
    btn.classList.toggle("hidden", !version);
    if (version) {
      btn.textContent = `ferrule ${version} is available`;
      btn.onclick = () => void invoke("update_open", { version }).catch((e) => status(`${e}`));
      if (!quiet) status("");
    } else if (!quiet) status("ferrule is up to date");
  } catch (e) {
    if (!quiet) status(`${e}`); // offline at launch is not news
  }
}
