async function createRoom() {
  const button = document.querySelector("#create-room");
  const errorMessage = document.querySelector("#create-error");
  errorMessage.hidden = true;
  button.disabled = true;
  try {
    const name = document.querySelector("#display-name").value.trim();
    if (!name) throw new Error("Enter your name before creating a room");
    const response = await fetch("/api/rooms", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({password: document.querySelector("#room-password").value})
    });
    if (!response.ok) throw new Error("Could not create room");
    const data = await response.json();
    sessionStorage.setItem(`room-host-${data.room_id}`, data.host_token);
    sessionStorage.setItem(`room-invite-${data.room_id}`, data.invite_token);
    sessionStorage.setItem("watch-name", name);
    sessionStorage.setItem("watch-password", document.querySelector("#room-password").value);
    location.href = `/room/${data.room_id}#invite=${encodeURIComponent(data.invite_token)}`;
  } catch (error) {
    errorMessage.textContent = error.message;
    errorMessage.hidden = false;
    button.disabled = false;
  }
}

function joinRoom(event) {
  event.preventDefault();
  const name = document.querySelector("#display-name").value.trim();
  const codeInput = document.querySelector("#join-room-code");
  const code = codeInput.value.trim().toUpperCase();
  const error = document.querySelector("#join-error");
  error.hidden = true;

  if (!name) {
    error.textContent = "Enter your name to join.";
    error.hidden = false;
    return;
  }
  if (code.length !== 4 || !/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(code)) {
    error.textContent = "Enter the 4-character room code.";
    error.hidden = false;
    return;
  }

  sessionStorage.setItem("watch-name", name);
  sessionStorage.setItem("watch-password", document.querySelector("#join-room-password").value);
  location.href = `/room/${encodeURIComponent(code)}`;
}

document.querySelector("#join-room-code").addEventListener("input", event=>{
  event.target.value = event.target.value.toUpperCase()
    .replace(/[^ABCDEFGHJKLMNPQRSTUVWXYZ23456789]/g, "")
    .slice(0, 4);
});
document.querySelector("#create-room").addEventListener("click", createRoom);
document.querySelector("#join-room-form").addEventListener("submit", joinRoom);

const homeNotice = sessionStorage.getItem("watch-home-notice");
if (homeNotice) {
  const notice = document.querySelector("#home-notice");
  notice.textContent = homeNotice;
  notice.hidden = false;
  sessionStorage.removeItem("watch-home-notice");
}
