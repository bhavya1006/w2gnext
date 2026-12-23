import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdir} from "node:fs/promises";
import {createServer} from "node:net";
import {resolve} from "node:path";
import {chromium} from "playwright";

const screenshotDir = resolve("test-results/watch-together");
await mkdir(screenshotDir, {recursive:true});

const port = await new Promise((resolve, reject)=>{
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", ()=>{
    const assigned = server.address().port;
    server.close(()=>resolve(assigned));
  });
});
const origin = `http://127.0.0.1:${port}`;
async function showControls(page) {
  if (!await page.locator("#movie-controls").isVisible()) {
    await page.locator("#stage").click();
  }
  await page.locator("#movie-controls").waitFor({state:"visible"});
}
async function captureScreenshot(page, filename, selector) {
  await page.evaluate(()=>document.querySelector("#toast")?.classList.remove("show"));
  const path = resolve(screenshotDir, filename);
  if (selector) await page.locator(selector).screenshot({path});
  else await page.screenshot({path});
}
const app = spawn(
  ".venv/bin/python",
  ["-m","gunicorn","wsgi:app","--bind",`127.0.0.1:${port}`,"--workers","1",
   "--worker-class","gthread","--threads","20","--log-level","error"],
  {env:{...process.env, APP_ORIGIN:"https://stale-origin.example"}, stdio:"ignore"},
);

let browser;
try {
  let ready = false;
  for (let attempt=0; attempt<100; attempt++) {
    if (app.exitCode !== null) throw new Error("Gunicorn exited before startup");
    try {
      const response = await fetch(`${origin}/health`);
      ready = response.ok;
      if (ready) break;
    } catch {}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(ready, true, "Flask/Gunicorn should become ready");

  browser = await chromium.launch({
    headless:true,
    args:[
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
    ],
  });
  const errors = [];
  const consoleErrors = [];
  const contextOptions = {
    permissions:["camera","microphone","clipboard-read","clipboard-write"],
    viewport:{width:390,height:844},
  };
  const hostContext = await browser.newContext(contextOptions);
  const guestContext = await browser.newContext(contextOptions);
  for (const context of [hostContext, guestContext]) {
    await context.addInitScript(()=>{
      window.__webrtcErrors = [];
      window.addEventListener("webrtc-error", event=>{
        window.__webrtcErrors.push({
          kind:event.detail.kind || "negotiation",
          message:event.detail.error?.message || String(event.detail.error),
        });
      });
    });
  }
  await hostContext.addInitScript(()=>{
    navigator.mediaDevices.getDisplayMedia = async constraints=>{
      window.__screenShareConstraints = constraints;
      const canvas = document.createElement("canvas");
      canvas.width = 1280;
      canvas.height = 720;
      const drawing = canvas.getContext("2d");
      const draw = ()=>{
        drawing.fillStyle = `hsl(${Date.now()%360} 70% 40%)`;
        drawing.fillRect(0,0,canvas.width,canvas.height);
        drawing.fillStyle = "white";
        drawing.font = "48px sans-serif";
        drawing.fillText("Screen share test",80,120);
        if (window.__screenCaptureStream?.getVideoTracks()[0]?.readyState === "live") {
          requestAnimationFrame(draw);
        }
      };
      const stream = canvas.captureStream(30);
      const audioContext = new AudioContext();
      const oscillator = audioContext.createOscillator();
      const destination = audioContext.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      for (const track of destination.stream.getAudioTracks()) stream.addTrack(track);
      window.__screenCaptureStream = stream;
      window.__screenAudioContext = audioContext;
      draw();
      return stream;
    };
    window.__testGetDisplayMedia = navigator.mediaDevices.getDisplayMedia;
  });
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  for (const page of [host,guest]) {
    page.on("pageerror", error=>{
      errors.push(error);
      console.error("Browser page error:", error.message);
    });
    page.on("console", message=>{
      if (message.type() === "error") {
        consoleErrors.push(message.text());
        console.error("Browser console:", message.text());
      }
    });
    page.on("requestfailed", request=>{
      console.error("Browser request failed:", request.url(), request.failure()?.errorText);
    });
  }
  guest.on("dialog", dialog=>dialog.accept("Guest"));
  host.on("dialog", dialog=>dialog.accept());
  await guestContext.addInitScript(()=>sessionStorage.setItem("watch-name","Guest"));

  await host.goto(origin);
  await host.locator("#display-name").fill("Host");
  await host.locator("#room-password").fill("secret");
  await host.locator("#create-room").click();
  await host.locator(".room-shell").waitFor({timeout:10000});
  await host.waitForFunction(()=>document.querySelector("#connection-status").dataset.state === "connected");
  const roomUrl = host.url();
  const roomCode = new URL(roomUrl).pathname.split("/").at(-1);
  await showControls(host);
  await captureScreenshot(host, "empty-stage-390.png");
  await host.setViewportSize({width:1280,height:900});
  await captureScreenshot(host, "empty-stage-1280.png");
  await captureScreenshot(host, "leave-controls-1280.png", "#movie-controls");
  for (const width of [320,390,768,1280]) {
    await host.setViewportSize({width,height:844});
    const dimensions = await host.evaluate(()=>({
      viewport:document.documentElement.clientWidth,
      content:document.documentElement.scrollWidth,
    }));
    assert.ok(
      dimensions.content <= dimensions.viewport,
      `room should not scroll horizontally at ${width}px: ${JSON.stringify(dimensions)}`,
    );
  }
  await host.setViewportSize({width:844,height:390});
  const landscapeDimensions = await host.evaluate(()=>({
    viewport:document.documentElement.clientWidth,
    content:document.documentElement.scrollWidth,
  }));
  assert.ok(landscapeDimensions.content <= landscapeDimensions.viewport, "landscape room should not scroll horizontally");
  await host.emulateMedia({reducedMotion:"reduce"});
  const reducedMotionDuration = await host.locator("#leave-button").evaluate(
    element=>getComputedStyle(element).transitionDuration,
  );
  assert.equal(reducedMotionDuration, "1e-05s");
  await host.emulateMedia({reducedMotion:"no-preference"});
  await host.setViewportSize({width:390,height:844});

  await guest.goto(origin);
  await guest.locator("#display-name").fill("Guest");
  await guest.locator("#join-room-password").fill("secret");
  await guest.locator("#join-room-code").fill(roomCode.toLowerCase());
  await guest.locator("#join-room").click();
  await guest.locator(".room-shell").waitFor({timeout:10000});

  try {
    await host.waitForFunction(()=>document.querySelectorAll(".participant").length >= 1, null, {timeout:8000});
  } catch (error) {
    console.error("Host join diagnostics:", await host.locator("body").innerText());
    console.error("Guest join diagnostics:", guest.url(), await guest.locator("body").innerText());
    throw error;
  }
  await guest.waitForFunction(()=>document.querySelectorAll(".participant").length >= 1, null, {timeout:8000});
  await Promise.all([host,guest].map(page=>page.waitForFunction(
    ()=>document.querySelectorAll(".participant").length === 2,
    null,
    {timeout:8000},
  )));
  const hostRoomUrl = host.url();
  await host.reload({waitUntil:"domcontentloaded", timeout:10000});
  await host.locator(".room-shell").waitFor({timeout:10000});
  assert.equal(host.url(), hostRoomUrl, "reloading should rejoin the current room");
  await host.waitForFunction(
    ()=>document.querySelector("#connection-status").dataset.state === "connected",
    null,
    {timeout:10000},
  );
  await Promise.all([host,guest].map(page=>page.waitForFunction(
    ()=>document.querySelectorAll(".participant").length === 2,
    null,
    {timeout:8000},
  )));
  await host.locator("#header-chat-button").click();
  assert.equal(await host.locator("#chat-empty").isVisible(), true);
  await captureScreenshot(host, "chat-open-390.png");
  await host.setViewportSize({width:1280,height:900});
  await captureScreenshot(host, "chat-open-1280.png");
  await host.setViewportSize({width:390,height:844});
  await host.locator("#chat-close").click();

  await guest.locator("#leave-button").click();
  await guest.waitForURL(`${origin}/`, {timeout:10000});
  await guest.locator("#home-notice").waitFor({state:"visible"});
  assert.match(await guest.locator("#home-notice").textContent(), /You left room/);
  await host.waitForFunction(()=>document.querySelectorAll(".participant").length === 1, null, {timeout:8000});
  assert.equal(await host.locator("#stage-empty").isVisible(), true);
  assert.match(await host.locator("#chat-messages").textContent(), /Guest left/);

  await guest.locator("#display-name").fill("Guest");
  await guest.locator("#join-room-password").fill("secret");
  await guest.locator("#join-room-code").fill(roomCode);
  await guest.locator("#join-room").click();
  await guest.locator(".room-shell").waitFor({timeout:10000});
  await Promise.all([host,guest].map(page=>page.waitForFunction(
    ()=>document.querySelectorAll(".participant").length === 2,
    null,
    {timeout:8000},
  )));
  await host.waitForFunction(
    ()=>document.querySelector("#remote-audio").srcObject?.getAudioTracks().length > 0,
    null,
    {timeout:20000},
  );
  await guest.waitForFunction(
    ()=>document.querySelector("#remote-audio").srcObject?.getAudioTracks().length > 0,
    null,
    {timeout:20000},
  );
  await showControls(host);
  await showControls(guest);
  await host.locator("#audio-button").click();
  await guest.locator("#audio-button").click();
  await host.waitForFunction(()=>!document.querySelector("#remote-audio").paused);
  await guest.waitForFunction(()=>!document.querySelector("#remote-audio").paused);
  await host.locator("#mic-button").click();
  assert.equal(await host.locator("#mic-button").getAttribute("aria-label"), "Unmute microphone");
  await host.locator("#stage").click();
  await host.locator("#movie-controls").waitFor({state:"hidden"});
  assert.equal(await host.locator("#mic-button").isHidden(), true);
  assert.equal(await host.locator("#chat-button").isHidden(), true);
  await showControls(host);
  await host.locator("#mic-button").click();
  assert.equal(await host.locator("#mic-button").getAttribute("aria-label"), "Mute microphone");

  await showControls(guest);
  await guest.locator("#camera-button").click();
  await guest.waitForFunction(
    ()=>[...document.querySelector("#camera-select").options].some(option=>option.text === "Guest"),
    null,
    {timeout:5000},
  );
  await guest.locator("#camera-select").selectOption({label:"Guest"});
  const guestCameraOverlay = guest.locator("#camera-overlays .camera-overlay");
  await guestCameraOverlay.waitFor({state:"visible",timeout:5000});
  assert.equal(await guestCameraOverlay.evaluate(element=>getComputedStyle(element).resize), "both");
  const cameraHandle = await guestCameraOverlay.locator("header").boundingBox();
  await guest.mouse.move(cameraHandle.x + 80, cameraHandle.y + 15);
  await guest.mouse.down();
  await guest.mouse.move(cameraHandle.x + 120, cameraHandle.y + 45);
  await guest.mouse.up();
  const guestCameraLeft = await guestCameraOverlay.evaluate(element=>element.style.left);
  assert.notEqual(guestCameraLeft, "");
  await guestCameraOverlay.locator("header button").click();
  assert.equal(await guestCameraOverlay.isHidden(), true);
  await guest.locator("#camera-select").selectOption({label:"Guest"});
  assert.equal(await guestCameraOverlay.isVisible(), true);
  await host.waitForFunction(
    ()=>[...document.querySelector("#camera-select").options]
      .some(option=>option.text === "Guest"),
    null,
    {timeout:20000},
  );
  assert.equal(await host.locator("#participant-tiles video").count(), 0);
  await showControls(host);
  await host.locator("#camera-button").click();
  await host.waitForFunction(
    ()=>[...document.querySelector("#camera-select").options].some(option=>option.text === "Guest"),
    null,
    {timeout:20000},
  );
  await host.locator("#camera-select").selectOption({label:"Guest"});
  const remoteCameraId = await host.locator("#camera-select").inputValue();
  const remoteCameraOverlay = host.locator(
    `#camera-overlays .camera-overlay[data-camera-id="${remoteCameraId}"]`,
  );
  await remoteCameraOverlay.waitFor({state:"visible",timeout:5000});
  await host.waitForFunction(
    ()=>document.querySelector("#camera-overlays .camera-overlay video")
      ?.srcObject?.getVideoTracks().length === 1,
  );
  const remoteCameraHandle = await remoteCameraOverlay.locator("header").boundingBox();
  await host.mouse.move(remoteCameraHandle.x + 80, remoteCameraHandle.y + 15);
  await host.mouse.down();
  await host.mouse.move(remoteCameraHandle.x + 120, remoteCameraHandle.y + 45);
  await host.mouse.up();
  const remoteCameraLeft = await remoteCameraOverlay.evaluate(element=>element.style.left);
  assert.notEqual(remoteCameraLeft, "");
  const beforeResize = await remoteCameraOverlay.boundingBox();
  const resizeHandle = await remoteCameraOverlay.locator(".camera-resize-handle").boundingBox();
  await host.mouse.move(resizeHandle.x + 12, resizeHandle.y + 12);
  await host.mouse.down();
  await host.mouse.move(resizeHandle.x + 36, resizeHandle.y + 36);
  await host.mouse.up();
  const afterResize = await remoteCameraOverlay.boundingBox();
  assert.ok(
    afterResize.width > beforeResize.width || afterResize.height > beforeResize.height,
    `camera overlay should resize: ${JSON.stringify({beforeResize, afterResize})}`,
  );
  await host.locator("#camera-select").selectOption({label:"Host"});
  assert.equal(await remoteCameraOverlay.isHidden(), true);
  assert.equal(await host.locator("#camera-overlays .camera-overlay:visible").count(), 1);
  await host.locator("#camera-select").selectOption({label:"Guest"});
  assert.equal(await remoteCameraOverlay.evaluate(element=>element.style.left), remoteCameraLeft);
  assert.equal(await host.locator("#camera-overlays .camera-overlay:visible").count(), 1);

  await showControls(guest);
  await showControls(host);
  await guest.locator("#chat-button").click();
  await host.locator("#chat-button").click();
  await host.keyboard.press("Escape");
  await host.locator("#chat-panel").waitFor({state:"hidden"});
  assert.equal(await host.evaluate(()=>document.activeElement.id), "chat-button");
  await host.locator("#header-chat-button").click();
  await host.locator("#chat-panel").waitFor({state:"visible"});
  await host.keyboard.press("Escape");
  await host.locator("#chat-panel").waitFor({state:"hidden"});
  await host.locator("#chat-button").click();
  await guest.locator("#chat-input").fill("browser test chat");
  await guest.locator("#chat-form button[type=submit]").click();
  await host.getByText("browser test chat").waitFor({timeout:5000});
  await guest.getByText("browser test chat").waitFor({timeout:5000});

  await host.locator("#chat-close").click();
  await guest.locator("#chat-input").fill("transparent message notification");
  await guest.locator("#chat-form button[type=submit]").click();
  await guest.locator("#chat-close").click();
  await host.locator("#chat-notification").waitFor({state:"visible",timeout:5000});
  await host.waitForFunction(()=>document.querySelector("#chat-notification").hidden, null, {timeout:8000});
  await host.locator("#stage").click();
  const bytes = await host.evaluate(async ()=>{
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext("2d");
    const audioContext = new AudioContext();
    await audioContext.resume();
    const oscillator = audioContext.createOscillator();
    const destination = audioContext.createMediaStreamDestination();
    oscillator.connect(destination);
    oscillator.start();
    const videoStream = canvas.captureStream(15);
    const stream = new MediaStream([
      ...videoStream.getVideoTracks(),
      ...destination.stream.getAudioTracks(),
    ]);
    const recorder = new MediaRecorder(stream, {mimeType:"video/webm;codecs=vp8,opus"});
    const chunks = [];
    recorder.ondataavailable = event=>event.data.size && chunks.push(event.data);
    recorder.start();
    const draw = () => {
      context.fillStyle = `hsl(${Date.now()%360} 70% 40%)`;
      context.fillRect(0,0,320,180);
      if (recorder.state === "recording") requestAnimationFrame(draw);
    };
    draw();
    await new Promise(resolve=>setTimeout(resolve,15000));
    const stopped = new Promise(resolve=>recorder.addEventListener("stop",resolve,{once:true}));
    recorder.stop();
    await stopped;
    oscillator.stop();
    await audioContext.close();
    stream.getTracks().forEach(track=>track.stop());
    videoStream.getTracks().forEach(track=>track.stop());
    const blob = new Blob(chunks,{type:"video/webm"});
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  await host.locator("#host-file").setInputFiles({
    name:"browser-smoke.webm",
    mimeType:"video/webm",
    buffer:Buffer.from(bytes),
  });
  await guest.waitForFunction(
    ()=>document.querySelector("#movie-video").srcObject?.getVideoTracks().length > 0,
    null,
    {timeout:20000},
  );
  await guest.waitForFunction(
    ()=>document.querySelector("#remote-audio").srcObject?.getAudioTracks().length >= 1,
    null,
    {timeout:20000},
  );
  await guest.waitForFunction(
    ()=>document.querySelector("#movie-audio").srcObject?.getAudioTracks().length >= 1,
    null,
    {timeout:20000},
  );
  await showControls(host);
  await host.evaluate(()=>document.querySelector("#compatibility").hidden = true);
  await showControls(host);
  await captureScreenshot(host, "active-presentation-390.png");
  await captureScreenshot(host, "leave-controls-390.png", "#movie-controls");
  await host.setViewportSize({width:1280,height:900});
  await captureScreenshot(host, "active-presentation-1280.png");
  await showControls(host);
  await captureScreenshot(host, "leave-controls-1280.png", "#movie-controls");
  await host.setViewportSize({width:390,height:844});
  await guest.waitForFunction(
    ()=>!document.querySelector("#movie-audio").srcObject?.getAudioTracks()[0]?.muted,
    null,
    {timeout:10000},
  );
  await showControls(host);
  await host.locator("#audio-button").click();
  const movieAudioRms = await guest.evaluate(async ()=>{
    const track = document.querySelector("#movie-audio").srcObject.getAudioTracks()[0];
    const audioContext = new AudioContext();
    await audioContext.resume();
    const source = audioContext.createMediaStreamSource(new MediaStream([track]));
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    await new Promise(resolve=>setTimeout(resolve,250));
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    const rms = Math.sqrt(samples.reduce((sum,sample)=>sum+sample*sample,0)/samples.length);
    source.disconnect();
    await audioContext.close();
    return rms;
  });
  const movieAudioState = movieAudioRms > 0.01 ? null : await Promise.all([
    host.evaluate(()=>({
      paused:document.querySelector("#movie-source").paused,
      currentTime:document.querySelector("#movie-source").currentTime,
      readyState:document.querySelector("#movie-source").readyState,
      networkState:document.querySelector("#movie-source").networkState,
    })),
    guest.evaluate(()=>({
      audio:document.querySelector("#movie-audio").srcObject.getAudioTracks()
        .map(track=>({readyState:track.readyState,muted:track.muted,enabled:track.enabled})),
    })),
  ]);
  assert.ok(
    movieAudioRms > 0.01,
    `movie audio should contain a signal, got RMS ${movieAudioRms}; state ${JSON.stringify(movieAudioState)}`,
  );

  await showControls(guest);
  await guest.waitForFunction(()=>!document.querySelector("#play-button").disabled);
  const playButton = guest.locator("#play-button");
  if (await playButton.getAttribute("aria-label") === "Pause") {
    await playButton.click();
    await host.waitForFunction(()=>document.querySelector("#movie-source").paused, null, {timeout:5000});
    await guest.waitForFunction(()=>document.querySelector("#play-button").getAttribute("aria-label") === "Play");
  }
  assert.equal(await playButton.getAttribute("aria-label"), "Play");
  await playButton.click();
  await host.waitForFunction(()=>!document.querySelector("#movie-source").paused, null, {timeout:5000});
  await guest.waitForFunction(()=>document.querySelector("#play-button").getAttribute("aria-label") === "Pause");
  await playButton.click();
  await host.waitForFunction(()=>document.querySelector("#movie-source").paused, null, {timeout:5000});
  await guest.waitForFunction(()=>document.querySelector("#play-button").getAttribute("aria-label") === "Play");
  await guest.locator("#forward-button").click();
  await host.waitForFunction(()=>document.querySelector("#movie-source").currentTime > 8, null, {timeout:5000});
  await guest.locator("#back-button").click();
  await host.waitForFunction(()=>document.querySelector("#movie-source").currentTime < 3, null, {timeout:5000});
  await playButton.click();
  await host.waitForFunction(()=>!document.querySelector("#movie-source").paused, null, {timeout:5000});
  await guest.waitForFunction(()=>document.querySelector("#play-button").getAttribute("aria-label") === "Pause");
  await guest.locator("#quality-select").selectOption("720p");

  await host.locator("#participants-button").click();
  assert.equal(await host.locator(".room-shell").evaluate(element=>element.classList.contains("hide-participants")), true);
  await host.locator("#participants-button").click();
  await showControls(host);
  await host.locator("#chat-button").click();
  assert.equal(await host.locator("#chat-panel").evaluate(element=>getComputedStyle(element).resize), "both");
  const dragHandle = await host.locator("#chat-drag-handle").boundingBox();
  await host.mouse.move(dragHandle.x + 90, dragHandle.y + 20);
  await host.mouse.down();
  await host.mouse.move(dragHandle.x + 130, dragHandle.y + 55);
  await host.mouse.up();
  assert.notEqual(await host.locator("#chat-panel").evaluate(element=>element.style.left), "");
  await host.locator("#chat-close").click();
  await showControls(host);
  await host.locator("#fullscreen-button").click();
  await host.waitForFunction(()=>document.fullscreenElement?.id === "stage", null, {timeout:5000});
  await host.locator("#fullscreen-button .minimize-icon").waitFor({state:"visible"});
  assert.equal(await host.locator("#fullscreen-button .minimize-icon").isVisible(), true);
  assert.notEqual(
    await host.locator("#fit-button svg path").getAttribute("d"),
    await host.locator("#fullscreen-button .maximize-icon path").getAttribute("d"),
  );
  const stageBounds = await host.locator("#stage").boundingBox();
  const displayToolsBounds = await host.locator(".display-tools").boundingBox();
  const callToolsBounds = await host.locator(".call-tools").boundingBox();
  const seekBounds = await host.locator(".seek-row").boundingBox();
  const playBounds = await host.locator("#play-button").boundingBox();
  const backBounds = await host.locator("#back-button").boundingBox();
  const forwardBounds = await host.locator("#forward-button").boundingBox();
  assert.ok(displayToolsBounds.x < stageBounds.x + stageBounds.width * 0.2);
  assert.ok(displayToolsBounds.y < stageBounds.y + stageBounds.height * 0.15);
  assert.ok(callToolsBounds.x > stageBounds.x + stageBounds.width * 0.75);
  assert.ok(seekBounds.y > stageBounds.y + stageBounds.height * 0.8);
  assert.ok(Math.abs(playBounds.x + playBounds.width / 2 - (stageBounds.x + stageBounds.width / 2)) < 4);
  assert.ok(backBounds.x < stageBounds.x + stageBounds.width * 0.25);
  assert.ok(forwardBounds.x > stageBounds.x + stageBounds.width * 0.65);
  assert.equal(await host.locator("#back-button").evaluate(element=>getComputedStyle(element).backgroundColor), "rgba(0, 0, 0, 0)");
  await host.locator("#movie-video").click({
    position:{x:stageBounds.width * 0.36,y:stageBounds.height * 0.38},
  });
  await host.locator("#movie-controls").waitFor({state:"hidden"});
  await host.locator("#movie-video").click({
    position:{x:stageBounds.width * 0.36,y:stageBounds.height * 0.38},
  });
  await host.locator("#movie-controls").waitFor({state:"visible"});
  await host.locator("#fullscreen-button").click();
  await host.waitForFunction(()=>!document.fullscreenElement, null, {timeout:5000});

  const previousMovieTrack = await guest.evaluate(
    ()=>document.querySelector("#movie-video").srcObject.getVideoTracks()[0].id,
  );
  await guest.locator("#host-file").setInputFiles({
    name:"guest-presentation.webm",
    mimeType:"video/webm",
    buffer:Buffer.from(bytes),
  });
  await host.waitForFunction(
    previousTrackId=>document.querySelector("#movie-video").srcObject
      ?.getVideoTracks().some(track=>track.id!==previousTrackId),
    previousMovieTrack,
    {timeout:20000},
  );
  await host.waitForFunction(
    ()=>document.querySelector("#movie-audio").srcObject?.getAudioTracks().length >= 1,
    null,
    {timeout:10000},
  );
  const handoffMovieAudioRms = await host.evaluate(async ()=>{
    const track = document.querySelector("#movie-audio").srcObject.getAudioTracks()[0];
    const audioContext = new AudioContext();
    await audioContext.resume();
    const source = audioContext.createMediaStreamSource(new MediaStream([track]));
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    await new Promise(resolve=>setTimeout(resolve,250));
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    const rms = Math.sqrt(samples.reduce((sum,sample)=>sum+sample*sample,0)/samples.length);
    source.disconnect();
    await audioContext.close();
    return rms;
  });
  assert.ok(
    handoffMovieAudioRms > 0.01,
    `new presenter movie audio should contain a signal, got RMS ${handoffMovieAudioRms}`,
  );

  await guest.locator("#leave-button").click();
  await guest.waitForURL(`${origin}/`, {timeout:10000});
  await host.waitForFunction(
    ()=>document.querySelector("#stage-empty").hidden === false &&
      document.querySelector("#movie-video").srcObject === null &&
      document.querySelector("#stage-status").textContent.includes("Guest stopped presenting"),
    null,
    {timeout:10000},
  );
  await guest.locator("#display-name").fill("Guest");
  await guest.locator("#join-room-code").fill(roomCode);
  await guest.locator("#join-room-password").fill("secret");
  await guest.locator("#join-room").click();
  await guest.locator(".room-shell").waitFor({timeout:10000});
  await Promise.all([host,guest].map(page=>page.waitForFunction(
    ()=>document.querySelectorAll(".participant").length === 2,
    null,
    {timeout:8000},
  )));
  await host.waitForFunction(
    ()=>document.querySelector("#remote-audio").srcObject?.getAudioTracks().length > 0,
    null,
    {timeout:20000},
  );

  await host.locator("#screen-share-button").click();
  await host.waitForFunction(
    ()=>window.__screenShareConstraints?.audio === true &&
      window.__screenShareConstraints.video.frameRate.ideal === 30 &&
      window.__screenShareConstraints.systemAudio === "include",
    null,
    {timeout:5000},
  );
  assert.equal(await host.locator("#screen-share-button span").textContent(), "Stop screen share");
  await guest.waitForFunction(
    ()=>document.querySelector("#movie-video").srcObject?.getVideoTracks().length === 1,
    null,
    {timeout:20000},
  );
  await guest.waitForFunction(
    ()=>document.querySelector("#movie-audio").srcObject?.getAudioTracks()
      .some(track=>!track.muted),
    null,
    {timeout:20000},
  );
  const screenAudioRms = await guest.evaluate(async ()=>{
    const track = document.querySelector("#movie-audio").srcObject.getAudioTracks()
      .find(item=>!item.muted);
    const audioContext = new AudioContext();
    await audioContext.resume();
    const source = audioContext.createMediaStreamSource(new MediaStream([track]));
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    await new Promise(resolve=>setTimeout(resolve,250));
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    const rms = Math.sqrt(samples.reduce((sum,sample)=>sum+sample*sample,0)/samples.length);
    source.disconnect();
    await audioContext.close();
    return rms;
  });
  assert.ok(screenAudioRms > 0.01, `screen audio should be sent to guests, got RMS ${screenAudioRms}`);
  await host.locator("#screen-share-button").click();
  await guest.waitForFunction(()=>document.querySelector("#movie-video").srcObject === null, null, {timeout:10000});
  assert.equal(await host.locator("#screen-share-button span").textContent(), "Share screen");
  await host.evaluate(()=>{
    Object.defineProperty(navigator, "userAgent", {
      configurable:true,
      value:"Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36",
    });
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
      configurable:true,
      value:undefined,
    });
  });
  await host.locator("#screen-share-button").click();
  await host.waitForFunction(
    ()=>document.querySelector("#toast").textContent.includes("Android browser does not expose screen capture"),
    null,
    {timeout:5000},
  );
  await host.evaluate(()=>{
    Object.defineProperty(navigator, "userAgent", {
      configurable:true,
      value:"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
    });
  });
  await host.locator("#screen-share-button").click();
  await host.waitForFunction(
    ()=>document.querySelector("#toast").textContent.includes("Update iOS, open this room in Safari"),
    null,
    {timeout:5000},
  );

  await host.evaluate(()=>{
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
      configurable:true,
      value:window.__testGetDisplayMedia,
    });
  });
  await host.locator("#screen-share-button").click();
  await guest.waitForFunction(
    ()=>document.querySelector("#movie-video").srcObject?.getVideoTracks().length === 1,
    null,
    {timeout:20000},
  );
  await host.locator("#leave-button").click();
  await host.waitForURL(`${origin}/`, {timeout:10000});
  assert.match(await host.locator("#home-notice").textContent(), /You left room/);
  await guest.waitForFunction(
    ()=>document.querySelectorAll(".participant").length === 1 &&
      document.querySelector("#stage-empty").hidden === false &&
      document.querySelector("#movie-video").srcObject === null,
    null,
    {timeout:10000},
  );
  assert.match(await guest.locator("#chat-messages").textContent(), /Host left/);

  const webrtcErrors = await Promise.all([host,guest].map(page=>page.evaluate(()=>window.__webrtcErrors)));
  assert.deepEqual(webrtcErrors.flat(), [], "WebRTC negotiation and quality updates should succeed");
  assert.deepEqual(errors, [], "browser pages should not throw JavaScript errors");
  assert.deepEqual(consoleErrors, [], "browser pages should not report console errors or missing DOM IDs");
  console.log(
    `Browser E2E passed: mic/camera/chat/movie/screen A/V, synced controls, quality, fullscreen and presenter handoff; audio RMS ${movieAudioRms.toFixed(3)} / ${handoffMovieAudioRms.toFixed(3)} / ${screenAudioRms.toFixed(3)}.`,
  );
  await hostContext.close();
  await guestContext.close();
} finally {
  await browser?.close();
  app.kill("SIGTERM");
}
