import { MovieManager } from "./movie/movie.js";
import { WebRtcMesh } from "./webrtc/mesh.js";

const requiredRoomIds = [
  "stage", "movie-video", "movie-source", "remote-audio", "movie-audio",
  "participant-tiles", "stage-empty", "stage-status", "stage-detail",
  "host-file-label", "host-file", "screen-share-button", "movie-controls",
  "camera-overlays", "camera-select", "chat-notification", "mic-button",
  "camera-button", "chat-panel", "chat-messages", "chat-empty", "chat-form",
  "chat-input", "chat-close", "chat-drag-handle", "toast", "seek-bar",
  "time-label", "quality-select", "room-title", "participants-button",
  "invite-button", "audio-button", "chat-button", "fit-button",
  "header-chat-button",
  "fullscreen-button", "play-button", "back-button", "forward-button",
  "compatibility", "compatibility-title", "compatibility-detail",
  "connection-status", "participant-count", "sidebar-participant-count",
  "leave-button", "control-leave-button", "rejoin-button", "connection-home",
  "presenter-label",
  "stage-loader",
  "sidebar-invite-button",
];
const missingRoomIds = requiredRoomIds.filter(id=>!document.getElementById(id));
if (missingRoomIds.length) {
  console.error(`Watch Together room template is missing required IDs: ${missingRoomIds.join(", ")}`);
}

const shell = document.querySelector(".room-shell");
const roomId = shell.dataset.room;
const iceConfig = JSON.parse(shell.dataset.ice);
const stage = document.querySelector("#stage");
const roomVideo = document.querySelector("#movie-video");
const movieSource = document.querySelector("#movie-source");
const remoteAudio = document.querySelector("#remote-audio");
const remoteMovieAudio = document.querySelector("#movie-audio");
const remoteAudioStream = new MediaStream();
const remoteMovieAudioStream = new MediaStream();
const movie = new MovieManager(movieSource);
const participantTiles = document.querySelector("#participant-tiles");
const stageEmpty = document.querySelector("#stage-empty");
const stageStatus = document.querySelector("#stage-status");
const stageDetail = document.querySelector("#stage-detail");
const hostFileLabel = document.querySelector("#host-file-label");
const screenShareButton = document.querySelector("#screen-share-button");
const controls = document.querySelector("#movie-controls");
const cameraOverlays = document.querySelector("#camera-overlays");
const cameraSelect = document.querySelector("#camera-select");
const chatNotification = document.querySelector("#chat-notification");
const micButton = document.querySelector("#mic-button");
const cameraButton = document.querySelector("#camera-button");
const chatPanel = document.querySelector("#chat-panel");
const chatMessages = document.querySelector("#chat-messages");
const toast = document.querySelector("#toast");
const seekBar = document.querySelector("#seek-bar");
const timeLabel = document.querySelector("#time-label");
const qualitySelect = document.querySelector("#quality-select");
const connectionStatus = document.querySelector("#connection-status");
const participantCount = document.querySelector("#participant-count");
const sidebarParticipantCount = document.querySelector("#sidebar-participant-count");
const chatEmpty = document.querySelector("#chat-empty");
const leaveButtons = [
  document.querySelector("#leave-button"),
  document.querySelector("#control-leave-button"),
];
const rejoinButton = document.querySelector("#rejoin-button");
const connectionHome = document.querySelector("#connection-home");
const presenterLabel = document.querySelector("#presenter-label");
const stageLoader = document.querySelector("#stage-loader");
const inviteTokenFromUrl = new URLSearchParams(location.hash.slice(1)).get("invite");
if (inviteTokenFromUrl) sessionStorage.setItem(`room-invite-${roomId}`, inviteTokenFromUrl);
const name = (sessionStorage.getItem("watch-name") || prompt("Your name", "Friend") || "Friend")
  .trim().slice(0, 24) || "Friend";
const password = sessionStorage.getItem("watch-password") || "";

sessionStorage.setItem("watch-name", name);
roomVideo.muted = true;
roomVideo.playsInline = true;
remoteAudio.srcObject = remoteAudioStream;
remoteMovieAudio.srcObject = remoteMovieAudioStream;

let socket;
let participantId = null;
let isHost = false;
let isPresenter = false;
let hostId = null;
let presenterId = null;
let micStream = null;
let cameraStream = null;
let movieStream = null;
let screenStream = null;
let presentationMode = null;
let mesh = null;
let seq = 0;
let lastAppliedControlSeq = 0;
let reconnectDelay = 1000;
let manuallyClosed = false;
let leaving = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let pendingPresenterDeparture = "";
let chatOpener = null;
let playbackState = {position:0, duration:0, state:"pause", seq:0};
let playbackQueue = Promise.resolve();
let controlsVisible = false;
let controlsTimer = null;
let chatCloseTimer = null;
let chatNotificationTimer = null;
const participantNames = new Map();
const cameraFeeds = new Map();
const hiddenCameraFeeds = new Set();
const remoteAudioRouting = new Map();
const remoteAudioByPeer = new Map();
let heartbeatTimer = null;
const globalListeners = [];

function addGlobalListener(target, type, listener, options) {
  target.addEventListener(type, listener, options);
  globalListeners.push({target, type, listener, options});
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(()=>toast.classList.remove("show"), 4000);
}

function setMovieControlsVisible(visible) {
  clearTimeout(controlsTimer);
  controlsVisible = Boolean(visible);
  controls.hidden = !controlsVisible;
  if (controlsVisible) {
    controlsTimer = setTimeout(()=>setMovieControlsVisible(false), 4500);
  }
}

function selectCameraFeed(participantId) {
  for (const [id, feed] of cameraFeeds) {
    feed.overlay.hidden = !participantId
      || (participantId === "all" ? hiddenCameraFeeds.has(id) : id !== participantId);
  }
}

function updateCameraPicker() {
  const selected = cameraSelect.value;
  const available = [...cameraFeeds.entries()]
    .filter(([, feed])=>feed.track.readyState === "live" && feed.track.enabled);
  const nameCounts = new Map();
  for (const [, feed] of available) {
    nameCounts.set(feed.name, (nameCounts.get(feed.name) || 0) + 1);
  }
  cameraSelect.replaceChildren(
    new Option("All", "all"),
    new Option("No camera overlay", ""),
  );
  for (const [id, feed] of available) {
    const label = nameCounts.get(feed.name) > 1 ? `${feed.name} #${id.slice(0,4)}` : feed.name;
    cameraSelect.add(new Option(label, id));
  }
  const stillAvailable = selected === "all" || available.some(([id])=>id === selected);
  cameraSelect.value = stillAvailable ? selected : "all";
  cameraSelect.disabled = available.length === 0;
  selectCameraFeed(cameraSelect.value);
}

function attachCameraDrag(overlay, handle) {
  handle.addEventListener("pointerdown", event=>{
    if (event.target.closest("button")) return;
    const bounds = overlay.getBoundingClientRect();
    const stageBounds = stage.getBoundingClientRect();
    const offsetX = event.clientX - bounds.left;
    const offsetY = event.clientY - bounds.top;
    handle.setPointerCapture(event.pointerId);
    const move = moveEvent=>{
      const left = Math.max(0, Math.min(stage.clientWidth - overlay.offsetWidth, moveEvent.clientX - stageBounds.left - offsetX));
      const top = Math.max(0, Math.min(stage.clientHeight - overlay.offsetHeight, moveEvent.clientY - stageBounds.top - offsetY));
      overlay.style.left = `${left}px`;
      overlay.style.top = `${top}px`;
      overlay.style.right = "auto";
    };
    const finish = ()=>{
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("pointercancel", finish);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
  });
}

function attachCameraResize(overlay, handle) {
  handle.addEventListener("pointerdown", event=>{
    event.preventDefault();
    event.stopPropagation();
    const bounds = overlay.getBoundingClientRect();
    const stageBounds = stage.getBoundingClientRect();
    const startWidth = bounds.width;
    const startHeight = bounds.height;
    const startX = event.clientX;
    const startY = event.clientY;
    handle.setPointerCapture(event.pointerId);
    const resize = moveEvent=>{
      const left = bounds.left - stageBounds.left;
      const top = bounds.top - stageBounds.top;
      const maxWidth = Math.max(125, stage.clientWidth - left);
      const maxHeight = Math.max(90, stage.clientHeight - top);
      const width = Math.min(maxWidth, Math.max(125, startWidth + moveEvent.clientX - startX));
      const height = Math.min(maxHeight, Math.max(90, startHeight + moveEvent.clientY - startY));
      overlay.style.width = `${width}px`;
      overlay.style.height = `${height}px`;
    };
    const finish = ()=>{
      handle.removeEventListener("pointermove", resize);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("pointercancel", finish);
    };
    handle.addEventListener("pointermove", resize);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
  });
}

function upsertCameraFeed(id, label, stream, track) {
  let feed = cameraFeeds.get(id);
  if (!feed) {
    const overlay = document.createElement("article");
    overlay.className = "camera-overlay";
    overlay.dataset.cameraId = id;
    const header = document.createElement("header");
    const title = document.createElement("span");
    const hideButton = document.createElement("button");
    hideButton.type = "button";
    hideButton.setAttribute("aria-label", "Hide this camera feed");
    hideButton.title = "Hide this camera feed";
    hideButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m18 6-12 12M6 6l12 12"/></svg>';
    const video = document.createElement("video");
    const resizeHandle = document.createElement("button");
    resizeHandle.type = "button";
    resizeHandle.className = "camera-resize-handle";
    resizeHandle.setAttribute("aria-label", "Resize camera feed");
    resizeHandle.title = "Resize camera feed";
    resizeHandle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v6h-6M21 21l-8-8M15 21l6-6"/></svg>';
    const index = cameraFeeds.size;
    overlay.style.left = index % 2 === 0 ? "3%" : "52%";
    overlay.style.top = index < 2 ? "3%" : "52%";
    overlay.style.right = "auto";
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    header.append(title, hideButton);
    overlay.append(header, video, resizeHandle);
    cameraOverlays.append(overlay);
    feed = {overlay, title, video, track, name:label};
    cameraFeeds.set(id, feed);
    attachCameraDrag(overlay, header);
    attachCameraResize(overlay, resizeHandle);
    hideButton.addEventListener("click", ()=>{
      if (cameraSelect.value === "all") {
        hiddenCameraFeeds.add(id);
        selectCameraFeed("all");
      } else if (cameraSelect.value === id) {
        cameraSelect.value = "";
        selectCameraFeed("");
      }
    });
    track.addEventListener("ended", ()=>removeCameraFeed(id), {once:true});
  }
  feed.name = label;
  feed.track = track;
  feed.title.textContent = label;
  feed.video.srcObject = stream;
  feed.video.play().catch(()=>{});
  updateCameraPicker();
  updateParticipantTiles();
}

function removeCameraFeed(id) {
  const feed = cameraFeeds.get(id);
  if (!feed) return;
  if (cameraSelect.value === id) cameraSelect.value = "all";
  hiddenCameraFeeds.delete(id);
  feed.video.srcObject = null;
  feed.overlay.remove();
  cameraFeeds.delete(id);
  updateCameraPicker();
  updateParticipantTiles();
}

function updateScreenShareButton() {
  const sharing = Boolean(screenStream);
  screenShareButton.querySelector("span").textContent = sharing ? "Stop screen share" : "Share screen";
  screenShareButton.setAttribute("aria-label", sharing ? "Stop screen sharing" : "Share screen");
  screenShareButton.title = sharing ? "Stop screen sharing" : "Share screen";
  screenShareButton.setAttribute("aria-pressed", String(sharing));
  screenShareButton.classList.toggle("sharing", sharing);
}

function screenShareUnavailableMessage() {
  if (!window.isSecureContext) {
    return "Screen sharing requires HTTPS. Open this room from its secure HTTPS address.";
  }
  const userAgent = navigator.userAgent;
  if (/android/i.test(userAgent)) {
    return "This Android browser does not expose screen capture to web apps. Use a native app with Android screen-capture support or share from a supported desktop browser.";
  }
  if (/iPhone|iPad|iPod/i.test(userAgent) ||
      (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1)) {
    return "This iPhone or iPad browser does not expose screen capture. Update iOS, open this room in Safari, then choose Start Broadcast and Safari in the screen-broadcast picker.";
  }
  return "This browser does not support screen sharing. Try an up-to-date supported browser over HTTPS.";
}

function showLocalScreen() {
  if (!screenStream) return;
  roomVideo.srcObject = screenStream;
  roomVideo.muted = true;
  roomVideo.play().catch(error=>showToast(`Screen preview failed: ${error.message}`));
  controls.classList.add("screen-sharing");
  stageEmpty.hidden = true;
  presentationMode = "screen";
}

async function stopScreenShare({notify=true, showStatus=true}={}) {
  const stream = screenStream;
  if (!stream) return;
  screenStream = null;
  presentationMode = null;
  updateScreenShareButton();
  if (notify && isPresenter) send({type:"presentation_ended"});
  await mesh?.removeLocalTracks("screen");
  stream.getTracks().forEach(track=>track.stop());
  if (roomVideo.srcObject === stream) roomVideo.srcObject = null;
  controls.classList.remove("screen-sharing");
  if (showStatus) {
    stageEmpty.hidden = false;
    stageStatus.textContent = "Screen sharing stopped";
    stageDetail.textContent = "Share a screen or choose a movie to continue.";
  }
  updatePresenterStatus();
}

async function startScreenShare() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showToast(screenShareUnavailableMessage());
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video:{frameRate:{ideal:30,max:60}},
      audio:true,
      systemAudio:"include",
    });
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) throw new Error("The browser did not provide a screen video track.");
    videoTrack.contentHint = "detail";

    await mesh?.removeLocalTracks("movie");
    if (movieStream) movie.cleanup();
    movieStream = null;
    if (screenStream) await stopScreenShare({notify:false, showStatus:false});
    screenStream = stream;
    screenStream.getVideoTracks().forEach(track=>{
      track.addEventListener("ended", ()=>{
        if (screenStream === stream) stopScreenShare();
      }, {once:true});
    });
    presentationMode = "screen";
    presenterId = participantId;
    isPresenter = true;
    send({type:"presenter_claim"});
    showLocalScreen();
    updateScreenShareButton();
    setMovieControlsVisible(true);
    mesh?.addLocalTracks(screenStream, "screen");
    updatePresenterStatus();
    showToast(stream.getAudioTracks().length
      ? "Screen and shared audio are being presented at source resolution"
      : "Screen is shared. To share system audio, choose a browser tab and enable its audio in the browser picker.");
  } catch (error) {
    if (screenStream === stream) {
      await stopScreenShare({notify:false, showStatus:false});
    } else {
      stream?.getTracks().forEach(track=>track.stop());
    }
    const message = error.name === "NotAllowedError"
      ? "Screen sharing was cancelled or not allowed. Approve the browser/system screen-broadcast prompt and try again."
      : `Could not share the screen: ${error.message}`;
    showToast(message);
  }
}

async function handlePresentationEnded(payload) {
  if (payload.presenter_id !== presenterId) return;
  if (participantId === presenterId && screenStream) {
    await stopScreenShare({notify:false, showStatus:false});
  } else {
    roomVideo.srcObject = null;
    presentationMode = null;
    remoteMovieAudioByPresenter(payload.presenter_id);
    controls.classList.remove("screen-sharing");
  }
  stageEmpty.hidden = false;
  stageStatus.textContent = "Screen sharing stopped";
  stageDetail.textContent = "The presenter can share a screen or choose a movie to continue.";
}

function openChat() {
  if (chatPanel.hidden) chatOpener = document.activeElement;
  chatPanel.hidden = false;
  chatNotification.hidden = true;
  document.querySelector("#chat-button").setAttribute("aria-pressed", "true");
  document.querySelector("#header-chat-button").setAttribute("aria-pressed", "true");
  clearTimeout(chatNotificationTimer);
  resetChatInactivityTimer();
  (document.querySelector("#chat-input").disabled
    ? document.querySelector("#chat-close")
    : document.querySelector("#chat-input")).focus();
}

function closeChat() {
  chatPanel.hidden = true;
  document.querySelector("#chat-button").setAttribute("aria-pressed", "false");
  document.querySelector("#header-chat-button").setAttribute("aria-pressed", "false");
  clearTimeout(chatCloseTimer);
  if (!leaving && chatOpener instanceof HTMLElement) chatOpener.focus();
  chatOpener = null;
}

function trapChatFocus(event) {
  if (event.key !== "Tab" || chatPanel.hidden) return;
  const focusable = [...chatPanel.querySelectorAll(
    'button:not(:disabled), input:not(:disabled), select:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
  )].filter(element=>!element.hidden);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function resetChatInactivityTimer() {
  clearTimeout(chatCloseTimer);
  if (!chatPanel.hidden) {
    chatCloseTimer = setTimeout(closeChat, 45000);
  }
}

function showChatNotification(message) {
  chatNotification.textContent = `${message.name || "Guest"}: ${message.text}`;
  chatNotification.hidden = false;
  resetChatNotificationTimer();
}

function resetChatNotificationTimer() {
  clearTimeout(chatNotificationTimer);
  if (!chatNotification.hidden) {
    chatNotificationTimer = setTimeout(()=>chatNotification.hidden=true, 6000);
  }
}

function removeRemoteAudio(peerId) {
  for (const trackId of [...(remoteAudioByPeer.get(peerId) || [])]) removeRemoteTrack(trackId);
}

function removeRemoteTrack(trackId) {
  const routing = remoteAudioRouting.get(trackId);
  if (!routing) return;
  routing.stream.removeTrack(routing.track);
  remoteAudioRouting.delete(trackId);
  const tracks = remoteAudioByPeer.get(routing.peerId);
  tracks?.delete(trackId);
  if (!tracks?.size) remoteAudioByPeer.delete(routing.peerId);
}

function appendSystemMessage(text) {
  const item = document.createElement("p");
  item.className = "chat-system-message";
  item.textContent = text;
  chatEmpty.hidden = true;
  chatMessages.append(item);
  while (chatMessages.querySelectorAll(".chat-message, .chat-system-message").length > 200) {
    chatMessages.querySelector(".chat-message, .chat-system-message")?.remove();
  }
}

function routeRemoteAudio(peerId, track, role) {
  const isPresentationAudio = role === "movie" || role === "screen";
  const stream = isPresentationAudio ? remoteMovieAudioStream : remoteAudioStream;
  const player = isPresentationAudio ? remoteMovieAudio : remoteAudio;
  const previous = remoteAudioRouting.get(track.id);
  if (previous?.stream !== stream) {
    previous?.stream.removeTrack(track);
    if (!stream.getTracks().some(item=>item.id === track.id)) stream.addTrack(track);
    remoteAudioRouting.set(track.id, {peerId, track, stream});
  }
  const tracks = remoteAudioByPeer.get(peerId) || new Set();
  tracks.add(track.id);
  remoteAudioByPeer.set(peerId, tracks);
  if (!previous) track.addEventListener("ended", ()=>removeRemoteTrack(track.id), {once:true});
  player.play().catch(()=>{});
  updateParticipantTiles();
}

function send(payload) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({...payload, seq:++seq}));
  }
}

function startHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => send({type:"heartbeat", timestamp:Date.now()}), 15000);
}

function setConnectionStatus(label, state) {
  connectionStatus.textContent = label;
  connectionStatus.dataset.state = state;
}

function showRoomEnded(message) {
  manuallyClosed = true;
  clearTimeout(reconnectTimer);
  setConnectionStatus("Room ended", "ended");
  connectionHome.hidden = false;
  document.querySelector("#chat-input").disabled = true;
  showToast(message);
}

function scheduleReconnect(delay=reconnectDelay) {
  if (leaving || manuallyClosed || reconnectTimer) return;
  if (reconnectAttempts >= 8) {
    setConnectionStatus("Disconnected", "disconnected");
    rejoinButton.hidden = false;
    connectionHome.hidden = false;
    return;
  }
  setConnectionStatus(`Reconnecting (${reconnectAttempts + 1})`, "reconnecting");
  reconnectTimer = setTimeout(()=>{
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect() {
  if (leaving || manuallyClosed ||
      socket?.readyState === WebSocket.CONNECTING ||
      socket?.readyState === WebSocket.OPEN) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  setConnectionStatus(reconnectAttempts ? `Reconnecting (${reconnectAttempts})` : "Connecting", "connecting");
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const currentSocket = new WebSocket(`${protocol}//${location.host}/ws`);
  socket = currentSocket;
  currentSocket.addEventListener("open", () => {
    reconnectDelay = 1000;
    setConnectionStatus("Connecting", "connecting");
    currentSocket.send(JSON.stringify({
      type:"join",
      room:roomId,
      name,
      password,
      invite_token:sessionStorage.getItem(`room-invite-${roomId}`) || undefined,
      host_token:sessionStorage.getItem(`room-host-${roomId}`) || undefined,
      reconnect_token:sessionStorage.getItem(`reconnect-${roomId}`) || undefined,
    }));
  });
  currentSocket.addEventListener("message", event => {
    try {
      handleMessage(JSON.parse(event.data)).catch(error=>{
        console.error("Could not process room message", error);
        showToast("A room message could not be processed");
      });
    } catch (error) {
      console.error("Could not process room message", error);
      showToast("Could not read a room message");
    }
  });
  currentSocket.addEventListener("close", () => {
    if (manuallyClosed || socket !== currentSocket) return;
    document.querySelector("#chat-input").disabled = true;
    reconnectAttempts += 1;
    scheduleReconnect();
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  });
  currentSocket.addEventListener("error", () => showToast("Signaling connection error"));
}

function addTile(id, label) {
  let tile = document.querySelector(`[data-participant="${CSS.escape(id)}"]`);
  if (!tile) {
    tile = document.createElement("article");
    tile.className = "participant";
    tile.dataset.participant = id;
    const avatar = document.createElement("span");
    avatar.className = "participant-avatar";
    avatar.setAttribute("aria-hidden", "true");
    const participantLabel = document.createElement("span");
    participantLabel.className = "participant-name";
    const badges = document.createElement("span");
    badges.className = "participant-badges";
    const kickButton = document.createElement("button");
    kickButton.className = "participant-kick";
    kickButton.type = "button";
    kickButton.textContent = "Remove";
    kickButton.setAttribute("aria-label", `Remove ${label} from the room`);
    kickButton.title = `Remove ${label} from the room`;
    kickButton.addEventListener("click", ()=>{
      if (isHost && id !== participantId && window.confirm(`Remove ${label} from the room?`)) {
        send({type:"kick", target:id});
      }
    });
    tile.append(avatar, participantLabel, badges, kickButton);
    participantTiles.append(tile);
  }
  tile.querySelector(".participant-avatar").textContent = label.slice(0,1).toUpperCase();
  const participantLabel = tile.querySelector(".participant-name");
  participantLabel.textContent = label;
  participantLabel.title = label;
  participantLabel.setAttribute("aria-label", label);
  const kickButton = tile.querySelector(".participant-kick");
  kickButton.hidden = !isHost || id === participantId;
  kickButton.setAttribute("aria-label", `Remove ${label} from the room`);
  kickButton.title = `Remove ${label} from the room`;
  updateParticipantTiles();
  return tile;
}

function updateParticipantTiles() {
  const count = participantTiles.querySelectorAll(".participant").length;
  participantCount.textContent = String(count);
  sidebarParticipantCount.textContent = String(count);
  for (const tile of participantTiles.querySelectorAll(".participant")) {
    const id = tile.dataset.participant;
    const label = participantNames.get(id) || "Participant";
    const badges = tile.querySelector(".participant-badges");
    badges.replaceChildren();
    const states = [];
    if (id === participantId) states.push("You");
    if (id === hostId) states.push("Host");
    if (id === presenterId) states.push("Presenting");
    if (id === participantId) {
      if (!micStream || micStream.getAudioTracks().every(track=>!track.enabled)) {
        states.push("Mic muted");
      }
      if (!cameraStream || cameraStream.getVideoTracks().every(track=>!track.enabled)) {
        states.push("Camera off");
      }
    } else {
      const hasVoice = [...(remoteAudioByPeer.get(id) || [])].some(trackId=>{
        const routing = remoteAudioRouting.get(trackId);
        return routing?.stream === remoteAudioStream &&
          routing.track.readyState === "live" && !routing.track.muted;
      });
      if (!hasVoice) states.push("Mic muted");
      const camera = cameraFeeds.get(id);
      if (!camera || camera.track.readyState !== "live" || !camera.track.enabled) {
        states.push("Camera off");
      }
    }
    for (const state of states) {
      const badge = document.createElement("span");
      badge.className = `participant-badge ${state === "Host" ? "host-badge" : ""}`;
      badge.textContent = state;
      badges.append(badge);
    }
    tile.classList.toggle("is-host", id === hostId);
    tile.classList.toggle("is-presenter", id === presenterId);
    tile.classList.toggle("is-you", id === participantId);
    tile.setAttribute("aria-label", `${label}${states.length ? `, ${states.join(", ")}` : ""}`);
    const kickButton = tile.querySelector(".participant-kick");
    kickButton.hidden = !isHost || id === participantId;
  }
}

function updatePresenterStatus() {
  const hasPresenter = Boolean(presenterId);
  setMovieControlsVisible(hasPresenter || controlsVisible);
  stageLoader.hidden = !hasPresenter || isPresenter || roomVideo.srcObject != null;
  if (!hasPresenter) {
    stageEmpty.hidden = false;
    stageStatus.textContent = pendingPresenterDeparture
      ? `${pendingPresenterDeparture} stopped presenting`
      : "Choose a presentation";
    stageDetail.textContent = pendingPresenterDeparture
      ? "Share a movie from your device or share a screen to continue."
      : "Share a movie from your device or share a screen.";
    presenterLabel.hidden = true;
  } else if (presentationMode === "screen" && isPresenter) {
    stageStatus.textContent = "Your screen is being shared";
    stageDetail.textContent = "Your selected screen and available system audio are shared live.";
  } else if (isPresenter) {
    stageStatus.textContent = movieStream ? "Your movie is on stage" : "Choose a presentation";
    stageDetail.textContent = movieStream
      ? "Playback controls are synced for everyone in the room."
      : "Share a screen or choose a movie to continue.";
  } else {
    stageEmpty.hidden = roomVideo.srcObject != null;
    stageStatus.textContent = presentationMode === "screen"
      ? "Connecting to the shared screen"
      : "Connecting to the movie";
    stageDetail.textContent = presentationMode === "screen"
      ? "The presenter is sharing a screen or browser tab."
      : "The presenter controls playback for everyone.";
  }
  if (hasPresenter) {
    const presenterName = participantNames.get(presenterId) || (isPresenter ? name : "Presenter");
    presenterLabel.textContent = isPresenter ? "You are presenting" : `${presenterName} is presenting`;
    presenterLabel.hidden = false;
  }
  updateParticipantTiles();
}

function showLocalMovie() {
  if (!movieStream) return;
  roomVideo.srcObject = new MediaStream(movieStream.getVideoTracks());
  roomVideo.muted = true;
  roomVideo.play().catch(error=>showToast(`Local movie preview failed: ${error.message}`));
}

async function startMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast("Microphone requires a secure connection (HTTPS) and a supported browser");
    return;
  }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},
      video:false,
    });
    micStream.getAudioTracks().forEach(track=>track.enabled=true);
    mesh?.addLocalTracks(micStream, "microphone");
    micButton.classList.add("active");
    micButton.setAttribute("aria-label", "Mute microphone");
    micButton.title = "Mute microphone";
    micButton.setAttribute("aria-pressed", "true");
    updateParticipantTiles();
  } catch (error) {
    showToast(`Microphone unavailable: ${error.message}`);
    micButton.classList.remove("active");
    micButton.setAttribute("aria-pressed", "false");
  }
}

async function toggleCamera() {
  if (cameraStream) {
    const track = cameraStream.getVideoTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      cameraButton.classList.toggle("active", track.enabled);
      cameraButton.setAttribute("aria-label", track.enabled ? "Turn camera off" : "Turn camera on");
      cameraButton.title = track.enabled ? "Turn camera off" : "Turn camera on";
      cameraButton.setAttribute("aria-pressed", String(track.enabled));
      if (track.enabled) {
        addTile(participantId, name);
        upsertCameraFeed(participantId, name, cameraStream, track);
      } else {
        updateCameraPicker();
      }
      updateParticipantTiles();
    }
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video:{width:{ideal:640},height:{ideal:360},frameRate:{ideal:15,max:24},facingMode:"user"},
      audio:false,
    });
    mesh?.addLocalTracks(cameraStream, "camera");
    addTile(participantId, name);
    upsertCameraFeed(participantId, name, cameraStream, cameraStream.getVideoTracks()[0]);
    cameraButton.classList.add("active");
    cameraButton.setAttribute("aria-label", "Turn camera off");
    cameraButton.title = "Turn camera off";
    cameraButton.setAttribute("aria-pressed", "true");
    updateParticipantTiles();
  } catch (error) {
    showToast(`Camera unavailable: ${error.message}`);
  }
}

async function handleJoined(data) {
  participantId = data.participant_id;
  isHost = data.host;
  hostId = data.host_id;
  presenterId = data.presenter_id;
  isPresenter = participantId === presenterId;
  pendingPresenterDeparture = "";
  reconnectAttempts = 0;
  reconnectDelay = 1000;
  setConnectionStatus("Connected", "connected");
  connectionHome.hidden = true;
  rejoinButton.hidden = true;
  if ((movieStream || screenStream) && !presenterId) {
    presenterId = participantId;
    isPresenter = true;
    send({type:"presenter_claim"});
  } else if ((movieStream || screenStream) && !isPresenter) {
    movie.cleanup();
    movieStream = null;
    screenStream?.getTracks().forEach(track=>track.stop());
    screenStream = null;
    presentationMode = null;
    updateScreenShareButton();
  }
  sessionStorage.setItem(`reconnect-${roomId}`, data.reconnect_token);
  hostFileLabel.hidden = false;
  mesh?.closeAll();
  mesh = new WebRtcMesh({iceConfig, participantId, send});
  for (const id of [...cameraFeeds.keys()]) removeCameraFeed(id);
  participantTiles.replaceChildren();
  for (const track of [...remoteAudioStream.getTracks(), ...remoteMovieAudioStream.getTracks()]) {
    removeRemoteTrack(track.id);
  }
  remoteAudioRouting.clear();
  remoteAudioByPeer.clear();
  participantNames.clear();
  for (const participant of data.participants) {
    participantNames.set(participant.id, participant.name);
    addTile(participant.id, participant.name);
    if (participant.id !== participantId) mesh.getPeer(participant.id);
  }
  if (micStream) mesh.addLocalTracks(micStream, "microphone");
  if (cameraStream) {
    mesh.addLocalTracks(cameraStream, "camera");
    const cameraTrack = cameraStream.getVideoTracks()[0];
    if (cameraTrack?.enabled) {
      addTile(participantId, name);
      upsertCameraFeed(participantId, name, cameraStream, cameraTrack);
    }
  }
  if (movieStream && isPresenter) {
    presentationMode = "movie";
    controls.classList.remove("screen-sharing");
    mesh.addLocalTracks(movieStream, "movie");
    showLocalMovie();
  } else if (screenStream && isPresenter) {
    presentationMode = "screen";
    mesh.addLocalTracks(screenStream, "screen");
    showLocalScreen();
    updateScreenShareButton();
  }
  chatMessages.replaceChildren(chatEmpty);
  chatEmpty.hidden = Boolean((data.chat || []).length);
  for (const message of data.chat || []) appendChat(message);
  document.querySelector("#chat-input").disabled = false;
  playbackState = data.playback || playbackState;
  lastAppliedControlSeq = playbackState.seq || 0;
  updatePresenterStatus();
  renderPlayback(playbackState);
  if (presenterId && !isPresenter) {
    send({type:"quality", to:presenterId, quality:qualitySelect.value});
  }
  if (!micStream) await startMicrophone();
}

async function handlePresenterChanged(payload) {
  const oldPresenter = payload.previous_id;
  const oldPresenterName = participantNames.get(oldPresenter) || pendingPresenterDeparture;
  const wasPresenter = isPresenter && participantId !== payload.presenter_id;
  presenterId = payload.presenter_id;
  isHost = participantId === hostId;
  isPresenter = participantId === presenterId;
  if (presenterId) pendingPresenterDeparture = "";
  else if (oldPresenterName) pendingPresenterDeparture = oldPresenterName;
  playbackState = payload.playback || {position:0,duration:0,state:"pause",seq:0};
  lastAppliedControlSeq = playbackState.seq || 0;

  if (wasPresenter) {
    await mesh?.removeLocalTracks("movie");
    await mesh?.removeLocalTracks("screen");
    movie.cleanup();
    movieStream = null;
    screenStream?.getTracks().forEach(track=>track.stop());
    screenStream = null;
    presentationMode = null;
    updateScreenShareButton();
    controls.classList.remove("screen-sharing");
    roomVideo.srcObject = null;
    roomVideo.muted = true;
    remoteMovieAudioStream.getTracks().forEach(track=>remoteMovieAudioStream.removeTrack(track));
  } else if (oldPresenter && oldPresenter !== participantId) {
    if (!isPresenter) {
      roomVideo.srcObject = null;
      roomVideo.muted = true;
    } else {
      if (presentationMode === "screen") showLocalScreen();
      else showLocalMovie();
    }
    remoteMovieAudioByPresenter(oldPresenter);
  }

  if (!isPresenter) {
    stageEmpty.hidden = false;
    stageStatus.textContent = presenterId
      ? "Connecting to the presenter"
      : pendingPresenterDeparture ? `${pendingPresenterDeparture} stopped presenting` : "Choose a movie to share";
    stageDetail.textContent = presenterId
      ? "The presenter controls playback for everyone."
      : "Anyone can present a movie from their device. The file is never uploaded.";
  }
  updatePresenterStatus();
  renderPlayback(playbackState);
  showToast(isPresenter ? "You are now presenting" : "Movie presenter changed");
}

function remoteMovieAudioByPresenter(peerId) {
  for (const trackId of [...(remoteAudioByPeer.get(peerId) || [])]) {
    const routing = remoteAudioRouting.get(trackId);
    if (routing?.stream === remoteMovieAudioStream) removeRemoteTrack(trackId);
  }
}

async function handleMessage(payload) {
  switch (payload.type) {
    case "joined":
      await handleJoined(payload);
      break;
    case "participant_joined": {
      const participant = payload.participant;
      participantNames.set(participant.id, participant.name);
      if (participant.host) hostId = participant.id;
      addTile(participant.id, participant.name);
      if (participant.id !== participantId) mesh?.getPeer(participant.id);
      showToast(`${participant.name} joined`);
      break;
    }
    case "participant_left": {
      const departedId = payload.participant_id;
      const departedName = participantNames.get(departedId) || "A participant";
      if (departedId === presenterId) {
        pendingPresenterDeparture = departedName;
        roomVideo.srcObject = null;
        presentationMode = null;
        controls.classList.remove("screen-sharing");
        remoteMovieAudioByPresenter(departedId);
        stageEmpty.hidden = false;
        stageStatus.textContent = `${departedName} stopped presenting`;
        stageDetail.textContent = "Share a movie from your device or share a screen to continue.";
      }
      appendSystemMessage(`${departedName} left`);
      document.querySelector(`[data-participant="${CSS.escape(departedId)}"]`)?.remove();
      removeCameraFeed(departedId);
      mesh?.close(departedId);
      removeRemoteAudio(departedId);
      participantNames.delete(departedId);
      updateParticipantTiles();
      break;
    }
    case "host_disconnected":
      hostId = null;
      isHost = false;
      updateParticipantTiles();
      showToast("The room creator disconnected. The room remains open.");
      break;
    case "chat":
      appendChat(payload.message);
      break;
    case "offer":
    case "answer":
      await mesh?.handleDescription(payload.from, payload.sdp);
      break;
    case "ice":
      await mesh?.handleIce(payload.from, payload.candidate);
      break;
    case "media_role":
      mesh?.setRemoteRole(payload.from, payload.stream_id, payload.role);
      break;
    case "quality":
      if (isPresenter) await mesh?.setMovieQualityForPeer(payload.from, payload.quality);
      break;
    case "presenter_changed":
      await handlePresenterChanged(payload);
      break;
    case "presentation_ended":
      await handlePresentationEnded(payload);
      break;
    case "playback_request":
      playbackQueue = playbackQueue
        .catch(error=>console.error("Earlier playback request failed", error))
        .then(()=>handlePlaybackRequest(payload));
      await playbackQueue;
      break;
    case "playback":
      playbackState = payload;
      lastAppliedControlSeq = Math.max(lastAppliedControlSeq, payload.seq || 0);
      renderPlayback(payload);
      break;
    case "kicked":
      await leaveRoom("kicked");
      break;
    case "error":
      if (payload.code === "origin_denied") {
        showRoomEnded("Connection blocked. Open the room from this app's own domain.");
        socket.close();
        break;
      }
      if (payload.code === "join_failed") {
        if ((payload.message || "").toLowerCase().includes("room is full")) {
          sessionStorage.setItem(
            "watch-home-notice",
            "This room is full (maximum 4 participants). Join a different room.",
          );
          manuallyClosed = true;
          socket.close();
          location.replace("/");
          break;
        }
        showRoomEnded(payload.message || "This room has ended or could not be joined.");
        socket.close();
        break;
      }
      showToast(payload.message || payload.code);
      break;
  }
}

function appendChat(message) {
  const item = document.createElement("div");
  item.className = "chat-message";
  const sender = document.createElement("strong");
  sender.textContent = message.name || "Guest";
  const text = document.createElement("p");
  text.textContent = message.text;
  item.append(sender, text);
  chatEmpty.hidden = true;
  chatMessages.append(item);
  while (chatMessages.querySelectorAll(".chat-message, .chat-system-message").length > 200) {
    chatMessages.querySelector(".chat-message, .chat-system-message")?.remove();
  }
  chatMessages.scrollTop = chatMessages.scrollHeight;
  if (chatPanel.hidden) {
    showChatNotification(message);
  } else {
    resetChatInactivityTimer();
  }
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return "0:00";
  const total = Math.floor(seconds);
  return `${Math.floor(total/60)}:${String(total%60).padStart(2,"0")}`;
}

function renderPlayback(playback) {
  if (!playback) return;
  const duration = Number.isFinite(playback.duration) ? playback.duration : 0;
  const position = Number.isFinite(playback.position) ? playback.position : 0;
  if (duration > 0) seekBar.value = String(Math.max(0, Math.min(100, position / duration * 100)));
  seekBar.disabled = duration <= 0;
  timeLabel.textContent = `${formatTime(position)} / ${formatTime(duration)}`;
  const playButton = document.querySelector("#play-button");
  const playing = playback.state === "play";
  playButton.setAttribute("aria-label", playing ? "Pause" : "Play");
  playButton.title = playing ? "Pause" : "Play";
  playButton.querySelector(".play-icon").toggleAttribute("hidden", playing);
  playButton.querySelector(".pause-icon").toggleAttribute("hidden", !playing);
  playButton.setAttribute("aria-pressed", String(playing));
}

function currentDuration() {
  return Number.isFinite(movie.video.duration) ? movie.video.duration : playbackState.duration || 0;
}

function currentPosition() {
  return isPresenter && Number.isFinite(movie.video.currentTime)
    ? movie.video.currentTime
    : playbackState.position || 0;
}

function requestPlayback(state, position=currentPosition()) {
  if (presentationMode === "screen") {
    showToast("Playback controls are unavailable while sharing a live screen");
    return;
  }
  if (!presenterId) {
    showToast("Choose a movie presenter first");
    return;
  }
  const duration = currentDuration();
  if (state === "play" || state === "pause") {
    playbackState = {...playbackState, state};
    renderPlayback(playbackState);
  }
  send({type:"playback", state, position, duration});
}

async function handlePlaybackRequest(request) {
  if (!isPresenter || !movieStream || presentationMode === "screen" ||
      request.seq <= lastAppliedControlSeq) return;
  try {
    if (request.state === "play") await movie.play();
    if (request.state === "pause") movie.pause();
    if (request.state === "seek") movie.seek(request.position);
    lastAppliedControlSeq = request.seq;
    const duration = currentDuration();
    const position = Number.isFinite(movie.video.currentTime) ? movie.video.currentTime : 0;
    send({
      type:"playback_applied",
      control_seq:request.seq,
      playing:!movie.video.paused,
      position,
      duration,
      wall_time:Date.now()/1000,
    });
  } catch (error) {
    showToast(`Presenter could not apply the playback request: ${error.message}`);
  }
}

async function broadcastMovie(file) {
  if (!file || !window.confirm("Take over movie presentation? Everyone will see and control this local file.")) {
    document.querySelector("#host-file").value = "";
    return;
  }
  stageStatus.textContent = "Preparing local playback...";
  try {
    if (screenStream) await stopScreenShare();
    await mesh?.removeLocalTracks("movie");
    if (movieStream) movie.cleanup();
    movieStream = null;
    await movie.unlockAudioCapture();
    const {info, advice} = await movie.load(file);
    const audioCaptureReady = await movie.prepareAudioCapture();
    const compatibility = document.querySelector("#compatibility");
    compatibility.hidden = false;
    document.querySelector("#compatibility-title").textContent = `${info.name} selected`;
    document.querySelector("#compatibility-detail").textContent = advice;
    setTimeout(()=>compatibility.hidden=true, 9000);
    movieStream = await movie.capture();
    if (!movieStream.getVideoTracks().length) throw new Error("No movie video track could be captured.");
    stageEmpty.hidden = true;
    await movie.play();
    showLocalMovie();
    send({type:"presenter_claim"});
    isPresenter = true;
    setMovieControlsVisible(true);
    mesh?.addLocalTracks(movieStream, "movie");
    await mesh?.setMovieQuality(qualitySelect.value);
    if (!movieStream.getAudioTracks().length) {
      showToast("Movie video is ready, but this browser did not provide a movie audio track");
    } else if (!audioCaptureReady) {
      showToast("Movie audio track is ready. Tap Enable Audio if guests cannot hear it.");
    } else {
      showToast("Movie video and audio are ready to share");
    }
  } catch (error) {
    stageStatus.textContent = "Movie could not be shared";
    stageEmpty.hidden = false;
    showToast(`Could not play this file: ${error.message}`);
  } finally {
    document.querySelector("#host-file").value = "";
  }
}

async function leaveRoom(reason="leave") {
  if (leaving) return;
  leaving = true;
  manuallyClosed = true;
  for (const button of leaveButtons) {
    button.disabled = true;
    button.textContent = "Leaving...";
  }
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  clearTimeout(controlsTimer);
  clearTimeout(chatCloseTimer);
  clearTimeout(chatNotificationTimer);
  clearTimeout(showToast.timer);
  clearTimeout(reconnectTimer);

  if (isPresenter && (movieStream || screenStream || presentationMode)) {
    try {
      await Promise.all([
        mesh?.removeLocalTracks("movie"),
        mesh?.removeLocalTracks("screen"),
      ]);
    } catch (error) {
      console.error("Could not detach presentation tracks before leaving", error);
    }
    send({type:"presentation_ended"});
  }
  screenStream?.getTracks().forEach(track=>track.stop());
  movieStream?.getTracks().forEach(track=>track.stop());
  micStream?.getTracks().forEach(track=>track.stop());
  cameraStream?.getTracks().forEach(track=>track.stop());
  screenStream = null;
  movieStream = null;
  micStream = null;
  cameraStream = null;
  presentationMode = null;
  movie.cleanup();

  for (const feed of cameraFeeds.values()) {
    feed.video.srcObject = null;
    feed.overlay.remove();
  }
  cameraFeeds.clear();
  hiddenCameraFeeds.clear();
  for (const trackId of [...remoteAudioRouting.keys()]) removeRemoteTrack(trackId);
  remoteAudioRouting.clear();
  remoteAudioByPeer.clear();
  for (const track of [...remoteAudioStream.getTracks(), ...remoteMovieAudioStream.getTracks()]) {
    remoteAudioStream.removeTrack(track);
    remoteMovieAudioStream.removeTrack(track);
  }
  roomVideo.srcObject = null;
  movieSource.srcObject = null;
  remoteAudio.srcObject = null;
  remoteMovieAudio.srcObject = null;
  cameraOverlays.replaceChildren();
  participantTiles.replaceChildren();
  chatMessages.replaceChildren();
  participantNames.clear();
  updateParticipantTiles();
  mesh?.closeAll();

  for (const {target, type, listener, options} of globalListeners) {
    target.removeEventListener(type, listener, options);
  }
  globalListeners.length = 0;
  if (reason !== "kicked") send({type:"leave"});
  socket?.close();
  if (reason !== "pagehide") {
    sessionStorage.removeItem("watch-password");
    sessionStorage.removeItem(`room-host-${roomId}`);
    sessionStorage.removeItem(`room-invite-${roomId}`);
    if (reason === "kicked") sessionStorage.removeItem(`reconnect-${roomId}`);
    sessionStorage.setItem(
      "watch-home-notice",
      reason === "kicked"
        ? `The room creator removed you from room ${roomId}.`
        : `You left room ${roomId}.`,
    );
    location.replace("/");
  }
}

document.querySelector("#host-file").addEventListener("change", event=>{
  const file = event.target.files?.[0];
  if (file) broadcastMovie(file);
});
screenShareButton.addEventListener("click", ()=>{
  if (screenStream) stopScreenShare();
  else startScreenShare();
});
document.querySelector('[data-action="movie"]').addEventListener("click", ()=>{
  document.querySelector("#host-file").click();
});
document.querySelector('[data-action="screen"]').addEventListener("click", ()=>screenShareButton.click());
leaveButtons.forEach(button=>button.addEventListener("click", ()=>leaveRoom("leave")));
rejoinButton.addEventListener("click", ()=>{
  reconnectAttempts = 0;
  reconnectDelay = 1000;
  manuallyClosed = false;
  rejoinButton.hidden = true;
  connectionHome.hidden = true;
  connect();
});

document.querySelector("#play-button").addEventListener("click", ()=>{
  const isPlaying = isPresenter && movieStream
    ? !movie.video.paused
    : playbackState.state === "play";
  requestPlayback(isPlaying ? "pause" : "play");
});
document.querySelector("#back-button").addEventListener("click", ()=>{
  requestPlayback("seek", Math.max(0, currentPosition() - 10));
});
document.querySelector("#forward-button").addEventListener("click", ()=>{
  requestPlayback("seek", Math.min(currentDuration(), currentPosition() + 10));
});
seekBar.addEventListener("change", event=>{
  const duration = currentDuration();
  if (duration <= 0) return;
  requestPlayback("seek", duration * (Number(event.target.value) / 100));
});

let lastPlaybackSyncAt = 0;
movie.video.addEventListener("timeupdate", ()=>{
  if (!isPresenter) return;
  const duration = currentDuration();
  const position = Number.isFinite(movie.video.currentTime) ? movie.video.currentTime : 0;
  playbackState = {state:movie.video.paused ? "pause" : "play", position, duration, seq:lastAppliedControlSeq};
  renderPlayback(playbackState);
  if (Date.now() - lastPlaybackSyncAt >= 1000 && lastAppliedControlSeq > 0) {
    lastPlaybackSyncAt = Date.now();
    send({
      type:"playback_sync",
      control_seq:lastAppliedControlSeq,
      playing:!movie.video.paused,
      position,
      duration,
      wall_time:Date.now()/1000,
    });
  }
});

qualitySelect.addEventListener("change", async ()=>{
  try {
    if (isPresenter) {
      await mesh?.setMovieQuality(qualitySelect.value);
    } else if (presenterId) {
      send({type:"quality", to:presenterId, quality:qualitySelect.value});
    }
  } catch (error) {
    showToast(`Could not change video quality: ${error.message}`);
  }
});

micButton.addEventListener("click", async ()=>{
  if (!micStream) return startMicrophone();
  const enabled = !micStream.getAudioTracks().every(track=>track.enabled);
  micStream.getAudioTracks().forEach(track=>track.enabled=enabled);
  micButton.classList.toggle("active", enabled);
  micButton.setAttribute("aria-label", enabled ? "Mute microphone" : "Unmute microphone");
  micButton.title = enabled ? "Mute microphone" : "Unmute microphone";
  micButton.setAttribute("aria-pressed", String(enabled));
  updateParticipantTiles();
});
cameraButton.addEventListener("click", toggleCamera);
cameraSelect.addEventListener("change", ()=>{
  if (cameraSelect.value === "all") hiddenCameraFeeds.clear();
  selectCameraFeed(cameraSelect.value);
});
document.querySelector("#chat-button").addEventListener("click", openChat);
document.querySelector("#header-chat-button").addEventListener("click", openChat);
document.querySelector("#chat-close").addEventListener("click", closeChat);
document.querySelector("#chat-form").addEventListener("submit", event=>{
  event.preventDefault();
  const input = document.querySelector("#chat-input");
  const text = input.value.trim();
  if (text && socket?.readyState !== WebSocket.OPEN) {
    showToast("Chat is unavailable while reconnecting");
    return;
  }
  if (text) send({type:"chat", text});
  input.value = "";
  resetChatInactivityTimer();
});
chatPanel.addEventListener("pointerdown", resetChatInactivityTimer);
chatPanel.addEventListener("pointermove", resetChatInactivityTimer);
chatPanel.addEventListener("keydown", event=>{
  resetChatInactivityTimer();
  trapChatFocus(event);
});
chatPanel.addEventListener("input", resetChatInactivityTimer);
document.querySelector("#chat-input").disabled = true;
chatNotification.addEventListener("click", openChat);
chatNotification.addEventListener("pointermove", resetChatNotificationTimer);
controls.addEventListener("pointermove", ()=>setMovieControlsVisible(true));
stage.addEventListener("click", event=>{
  if (event.target.closest(".movie-controls, .chat-panel, .camera-overlays, .chat-notification")) {
    return;
  }
  setMovieControlsVisible(!controlsVisible);
});
document.querySelector("#audio-button").addEventListener("click", async ()=>{
  try {
    await movie.enableAudio();
    await Promise.all([remoteAudio.play(), remoteMovieAudio.play()]);
    if (!isPresenter) await roomVideo.play().catch(()=>{});
    const audioButton = document.querySelector("#audio-button");
    audioButton.classList.add("active");
    audioButton.setAttribute("aria-label", "Audio enabled");
    audioButton.title = "Audio enabled";
    audioButton.setAttribute("aria-pressed", "true");
    showToast("Call and movie audio enabled");
  } catch (error) {
    showToast(`Audio could not be enabled: ${error.message}`);
  }
});
async function copyInviteLink() {
  try {
    await navigator.clipboard.writeText(location.href);
    showToast("Invitation link copied");
  } catch {
    showToast("Copy this room link: " + location.href);
  }
}
document.querySelector("#invite-button").addEventListener("click", copyInviteLink);
document.querySelector("#sidebar-invite-button").addEventListener("click", copyInviteLink);
document.querySelector("#participants-button").addEventListener("click", ()=>{
  const hidden = shell.classList.toggle("hide-participants");
  document.querySelector("#participants-button").setAttribute("aria-pressed", String(hidden));
});
document.querySelector("#fit-button").addEventListener("click", ()=>{
  const cover = document.querySelector("#stage").classList.toggle("fit-cover");
  document.querySelector("#fit-button").setAttribute("aria-pressed", String(cover));
});
document.querySelector("#fullscreen-button").addEventListener("click", async ()=>{
  try {
    if (document.fullscreenElement === stage) await document.exitFullscreen();
    else await stage.requestFullscreen();
  } catch (error) {
    showToast(`Fullscreen is unavailable: ${error.message}`);
  }
});
addGlobalListener(document, "fullscreenchange", ()=>{
  const fullscreen = document.fullscreenElement === stage;
  document.querySelector("#fullscreen-button").setAttribute(
    "aria-label",
    fullscreen ? "Exit fullscreen" : "Enter fullscreen",
  );
  document.querySelector("#fullscreen-button").title = fullscreen ? "Exit fullscreen" : "Enter fullscreen";
  document.querySelector("#fullscreen-button").setAttribute("aria-pressed", String(fullscreen));
  document.querySelector("#fullscreen-button .maximize-icon").toggleAttribute("hidden", fullscreen);
  document.querySelector("#fullscreen-button .minimize-icon").toggleAttribute("hidden", !fullscreen);
});

const chatDragHandle = document.querySelector("#chat-drag-handle");
chatDragHandle.addEventListener("pointerdown", event=>{
  if (event.target.closest("button")) return;
  const bounds = chatPanel.getBoundingClientRect();
  const stageBounds = stage.getBoundingClientRect();
  const offsetX = event.clientX - bounds.left;
  const offsetY = event.clientY - bounds.top;
  chatDragHandle.setPointerCapture(event.pointerId);
  const move = moveEvent=>{
    const left = Math.max(0, Math.min(stage.clientWidth - chatPanel.offsetWidth, moveEvent.clientX - stageBounds.left - offsetX));
    const top = Math.max(0, Math.min(stage.clientHeight - chatPanel.offsetHeight, moveEvent.clientY - stageBounds.top - offsetY));
    chatPanel.style.left = `${left}px`;
    chatPanel.style.top = `${top}px`;
    chatPanel.style.right = "auto";
    chatPanel.style.bottom = "auto";
  };
  const finish = ()=>{
    chatDragHandle.removeEventListener("pointermove", move);
    chatDragHandle.removeEventListener("pointerup", finish);
    chatDragHandle.removeEventListener("pointercancel", finish);
  };
  chatDragHandle.addEventListener("pointermove", move);
  chatDragHandle.addEventListener("pointerup", finish);
  chatDragHandle.addEventListener("pointercancel", finish);
});

function handlePageShow(event) {
  if (!event.persisted) return;
  leaving = false;
  manuallyClosed = false;
  for (const button of leaveButtons) {
    button.disabled = false;
    button.textContent = "Leave";
  }
  reconnectAttempts = 0;
  reconnectDelay = 1000;
  startHeartbeat();
  setupGlobalListeners();
  connect();
}

function setupGlobalListeners() {
  addGlobalListener(window, "remote-track", event=>{
    const {peerId, track, role} = event.detail;
    if (track.kind === "audio") routeRemoteAudio(peerId, track, role);
    if (track.kind !== "video") return;
    const label = participantNames.get(peerId) || `Participant ${peerId.slice(0,5)}`;
    if (peerId === presenterId && (role === "movie" || role === "screen")) {
      roomVideo.srcObject = new MediaStream([track]);
      roomVideo.muted = true;
      stageEmpty.hidden = true;
      presentationMode = role;
      controls.classList.toggle("screen-sharing", role === "screen");
      updatePresenterStatus();
      roomVideo.play().catch(()=>showToast("Tap the audio button to start playback"));
      return;
    }
    if (role === "camera") {
      const tileStream = new MediaStream([track]);
      addTile(peerId, label);
      upsertCameraFeed(peerId, label, tileStream, track);
    }
  });

  addGlobalListener(window, "peer-state", event=>{
    const {peerId, state} = event.detail;
    const tile = document.querySelector(`[data-participant="${CSS.escape(peerId)}"]`);
    if (!tile) return;
    if (state === "failed" || state === "disconnected") {
      tile.classList.add("peer-disconnected");
    } else if (state === "connected") {
      tile.classList.remove("peer-disconnected");
    }
    let retry = tile.querySelector(".peer-retry");
    if (state === "failed" || state === "disconnected") {
      if (!retry) {
        retry = document.createElement("button");
        retry.className = "peer-retry";
        retry.type = "button";
        retry.textContent = "Retry";
        retry.setAttribute("aria-label", `Retry connection to ${participantNames.get(peerId) || "participant"}`);
        retry.title = "Retry connection";
        retry.addEventListener("click", ()=>{
          retry.disabled = true;
          retry.textContent = "Retrying...";
          mesh?.close(peerId);
          mesh?.getPeer(peerId);
        });
        tile.append(retry);
      }
      retry.disabled = false;
      retry.textContent = "Retry";
      if (state === "failed") {
        showToast("Direct connection failed. Check TURN relay settings or retry the participant.");
      }
    } else if (state === "connected") {
      retry?.remove();
      tile.classList.remove("peer-disconnected");
    }
  });

  addGlobalListener(window, "webrtc-error", event=>{
    console.error(
      "WebRTC operation failed",
      event.detail.kind || "negotiation",
      event.detail.quality || "",
      event.detail.error,
    );
    showToast(`Call or movie connection failed: ${event.detail.error.message}`);
  });

  addGlobalListener(document, "visibilitychange", ()=>{
    if (document.hidden) return;
    if (socket?.readyState === WebSocket.OPEN) {
      send({type:"heartbeat", timestamp:Date.now()});
    } else {
      document.querySelector("#chat-input").disabled = true;
      if (socket?.readyState !== WebSocket.CONNECTING) scheduleReconnect(0);
    }
  });
  addGlobalListener(document, "keydown", event=>{
    if (event.key === "Escape" && !chatPanel.hidden) {
      event.preventDefault();
      closeChat();
    }
  });
  addGlobalListener(window, "pagehide", ()=>{
    window.addEventListener("pageshow", handlePageShow, {once:true});
    void leaveRoom("pagehide");
  });
}

setupGlobalListeners();
startHeartbeat();
connect();
