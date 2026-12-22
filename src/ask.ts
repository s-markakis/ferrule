// A small modal that asks for one line of input and resolves with it, or null
// if dismissed. Built on demand so it needs no markup of its own.
function ask(title: string, hint: string, secret: boolean, value: string): Promise<string | null> {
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
    input.type = secret ? "password" : "text";
    input.className = "ask-input";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = value;
    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    const ok = document.createElement("button");
    ok.textContent = "OK";
    ok.className = "primary";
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
    ok.addEventListener("click", () => done(input.value));
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // keep app shortcuts from firing while typing here
      if (e.key === "Enter") done(input.value);
      else if (e.key === "Escape") done(null);
    });
    input.focus();
    input.select();
  });
}

// Ask for a secret (the vault passphrase). Empty counts as dismissed.
export async function askSecret(title: string, hint: string): Promise<string | null> {
  return (await ask(title, hint, true, "")) || null;
}

// Ask for a line of text. An empty answer is returned as "" (it can mean
// "reset to default"); only dismissal is null.
export function askText(title: string, hint: string, value = ""): Promise<string | null> {
  return ask(title, hint, false, value);
}
