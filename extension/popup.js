const statusPill = document.getElementById("statusPill");
const statusText = document.getElementById("statusText");
const portVal = document.getElementById("portVal");
const profileIdVal = document.getElementById("profileIdVal");
const attachedVal = document.getElementById("attachedVal");
const profileNameInput = document.getElementById("profileNameInput");
const saveNameBtn = document.getElementById("saveNameBtn");
const togglePauseBtn = document.getElementById("togglePauseBtn");
const detachBtn = document.getElementById("detachBtn");
const reconnectBtn = document.getElementById("reconnectBtn");

let isPaused = false;
let initializedInput = false;

function render(state) {
  isPaused = Boolean(state.paused);
  portVal.textContent = String(state.port || 18765);
  profileIdVal.textContent = state.profileId || "...";
  attachedVal.textContent = String((state.attachedTabs || []).length);

  if (!initializedInput) {
    profileNameInput.value = state.profileName || "";
    initializedInput = true;
  }

  statusPill.className = "pill";
  if (isPaused) {
    statusPill.classList.add("paused");
    statusText.textContent = "Pausado";
    togglePauseBtn.textContent = "Reanudar";
  } else if (state.connected) {
    statusPill.classList.add("on");
    statusText.textContent = "Conectado";
    togglePauseBtn.textContent = "Pausar";
  } else {
    statusText.textContent = "Esperando MCP";
    togglePauseBtn.textContent = "Pausar";
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: "AGY_GET_STATUS" }, (res) => {
    if (res) render(res);
  });
}

function saveProfileName() {
  const val = profileNameInput.value.trim();
  chrome.runtime.sendMessage({ type: "AGY_SET_PROFILE_NAME", profileName: val }, () => {
    saveNameBtn.textContent = "✓";
    setTimeout(() => {
      saveNameBtn.textContent = "OK";
    }, 900);
  });
}

saveNameBtn.addEventListener("click", saveProfileName);
profileNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") saveProfileName();
});

togglePauseBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "AGY_SET_PAUSED", paused: !isPaused }, refresh);
});

detachBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "AGY_DETACH_ALL" }, refresh);
});

reconnectBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "AGY_RECONNECT" }, () => {
    setTimeout(refresh, 400);
  });
});

refresh();
