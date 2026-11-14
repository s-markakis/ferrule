// A small modal that asks for a secret (the vault passphrase) and resolves with
// it, or null if dismissed. Built on demand so it needs no markup of its own.
export function askSecret(title: string, hint: string): Promise<string | null> {
  return new Promise((resolve) => {
    const modal = document.createElement("div");
    modal.className = "modal";
    const box = document.createElement("div");
    box.className = "modal-box";
    const h = document.createElement("div");
    h.className = "modal-title";
    h.textContent = title;
    const info = document.createElement("div");
    info.className = "modal-info";
    info.textContent = hint;
    const input = document.createElement("input");
    input.type = "password";
    input.className = "ask-input";
    input.autocomplete = "off";
    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    const ok = document.createElement("button");
    ok.textContent = "OK";
    actions.append(cancel, ok);
    box.append(h, info, input, actions);
    modal.appendChild(box);
    document.body.appendChild(modal);

    const done = (v: string | null) => {
      input.value = "";
      modal.remove();
      resolve(v);
    };
    cancel.addEventListener("click", () => done(null));
    ok.addEventListener("click", () => done(input.value || null));
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // keep app shortcuts from firing while typing a secret
      if (e.key === "Enter") done(input.value || null);
      else if (e.key === "Escape") done(null);
    });
    input.focus();
  });
}
