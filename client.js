// ===================================================================
// LowBW Call client
//
// Design principles:
//   1. Audio is sacred, always. It gets bandwidth priority no matter what.
//   2. Video quality is ADAPTIVE, not fixed. On a good link (like a real
//      college wifi with a few Mbps) it should look good — sharp, smooth,
//      full resolution. On a bad link it should shrink itself down through
//      quality tiers, and only fully disable as a last resort.
//   3. We continuously measure the link's actual available bandwidth
//      (WebRTC's own congestion-control estimate, not just what we happen
//      to be sending) and pick the best quality tier that fits it.
//   4. Total link death (0kbps) is normal, not fatal — reconnect, don't end
//      the call.
//   5. Changes are made with hysteresis (require sustained good/bad
//      readings) so quality doesn't flicker up and down every couple of
//      seconds.
// ===================================================================

const $ = (id) => document.getElementById(id);

const els = {
  roomId: $('roomId'),
  joinBtn: $('joinBtn'),
  leaveBtn: $('leaveBtn'),
  advancedToggle: $('advancedToggle'),
  advancedPanel: $('advancedPanel'),
  chatBtn: $('chatBtn'),
  chatBadge: $('chatBadge'),
  chatPanel: $('chatPanel'),
  chatMessages: $('chatMessages'),
  chatInput: $('chatInput'),
  chatSendBtn: $('chatSendBtn'),
  chatCloseBtn: $('chatCloseBtn'),
  chatTypingIndicator: $('chatTypingIndicator'),
  moreBtn: $('moreBtn'),
  moreMenu: $('moreMenu'),
  fsMenuLabel: $('fsMenuLabel'),
  permBtn: $('permBtn'),
  banner: $('banner'),
  localVideo: $('localVideo'),
  remoteVideo: $('remoteVideo'),
  connDot: $('connDot'),
  connLabel: $('connLabel'),
  linkDot: $('linkDot'),
  linkText: $('linkText'),
  statVideo: $('statVideo'),
  statAudioKbps: $('statAudioKbps'),
  statVideoKbps: $('statVideoKbps'),
  statLoss: $('statLoss'),
  statRtt: $('statRtt'),
  statJitter: $('statJitter'),
  statTier: $('statTier'),
  statAvailBw: $('statAvailBw'),
  micBtn: $('micBtn'),
  camBtn: $('camBtn'),
  fullscreenBtn: $('fullscreenBtn'),
  pipBtn: $('pipBtn'),
  switchCamBtn: $('switchCamBtn'),
  videosContainer: $('videosContainer'),
  callStage: $('callStage'),
  micIconOn: $('micIconOn'),
  micIconOff: $('micIconOff'),
  camIconOn: $('camIconOn'),
  camIconOff: $('camIconOff'),
  fsIconEnter: $('fsIconEnter'),
  fsIconExit: $('fsIconExit'),
};

// ---- Quality tiers, best to worst. -----------------------------------
// scaleResolutionDownBy divides the captured resolution (see CAPTURE
// below) — e.g. 640x480 captured with scaleResolutionDownBy=2 sends
// roughly 320x240. This lets us change quality instantly via
// RTCRtpSender.setParameters() without re-requesting the camera.
const QUALITY_TIERS = [
  { label: 'HD',      minAvailKbps: 1400, videoBitrateKbps: 900, scaleResolutionDownBy: 1,   maxFramerate: 30 },
  { label: 'High',    minAvailKbps: 700,  videoBitrateKbps: 450, scaleResolutionDownBy: 1,    maxFramerate: 24 },
  { label: 'Medium',  minAvailKbps: 300,  videoBitrateKbps: 220, scaleResolutionDownBy: 1.5,  maxFramerate: 20 },
  { label: 'Low',     minAvailKbps: 120,  videoBitrateKbps: 110, scaleResolutionDownBy: 2,    maxFramerate: 15 },
  { label: 'Minimal', minAvailKbps: 40,   videoBitrateKbps: 50,  scaleResolutionDownBy: 4,    maxFramerate: 10 },
];
// Below QUALITY_TIERS[last].minAvailKbps, video gets disabled entirely and
// only audio continues.

const CAPTURE = {
  // Capture at the highest resolution we'd ever want to send (HD tier).
  // Lower tiers downscale from this via scaleResolutionDownBy rather than
  // re-requesting the camera at a different resolution.
  width: 1280,
  height: 720,
  fps: 30,
};

// CAPTURE.width/height above is a landscape shape (1280x720). Requesting
// that literally, unconditionally, forces every capture into landscape
// even when a phone is held upright — the camera then delivers a
// horizontally-squeezed frame that doesn't match what's actually in front
// of it. WhatsApp/FaceTime capture in whatever orientation the phone is
// actually held; this does the same by swapping width/height when the
// device is currently in portrait.
function getOrientationAwareCaptureSize() {
  const isPortrait = window.matchMedia('(orientation: portrait)').matches;
  return isPortrait
    ? { width: CAPTURE.height, height: CAPTURE.width }
    : { width: CAPTURE.width, height: CAPTURE.height };
}

// ---------------------------------------------------------------------
// Outgoing video correction via canvas re-encode.
//
// The problem: what you see in your own local preview is always correctly
// oriented — browsers guarantee that for on-screen display. But iOS
// Safari doesn't reliably carry that same correction into the actual
// WebRTC-encoded video it sends, so the raw camera track can arrive at
// the other end sideways and/or still mirrored (front cameras are
// physically mirrored at the sensor level; the correction is a display-
// time fix, not always reflected in the transmitted bitstream).
//
// Fix: instead of sending the raw camera track, continuously redraw the
// local <video> element (which is already correct) onto a hidden canvas,
// and send THAT stream. The frames going out are then already-correct
// pixels with no orientation metadata for any receiver to misinterpret.
// ---------------------------------------------------------------------
let captureCanvas = null;
let captureCtx = null;
let canvasStreamObj = null;
let canvasDrawing = false;
let canvasRafId = null;

function syncCanvasSize() {
  const w = els.localVideo.videoWidth || CAPTURE.width;
  const h = els.localVideo.videoHeight || CAPTURE.height;
  if (captureCanvas.width !== w || captureCanvas.height !== h) {
    captureCanvas.width = w;
    captureCanvas.height = h;
  }
}

function drawCanvasFrame() {
  if (!canvasDrawing) return;
  if (els.localVideo.readyState >= 2 && els.localVideo.videoWidth) {
    syncCanvasSize();
    // ctx.drawImage() reads the raw video frame data, NOT the CSS-
    // transformed visual — so the scaleX(-1) mirror on #localVideo for
    // self-preview has zero effect here.  Front cameras physically
    // produce a horizontally-flipped image (sensor-level mirror); the
    // browser's CSS transform only fixes that for on-screen display.
    // Without this canvas-level flip the remote peer sees a mirrored
    // view (text/signs backwards, movements reversed).
    if (facingMode === 'user') {
      captureCtx.save();
      captureCtx.translate(captureCanvas.width, 0);
      captureCtx.scale(-1, 1);
      captureCtx.drawImage(els.localVideo, 0, 0, captureCanvas.width, captureCanvas.height);
      captureCtx.restore();
    } else {
      captureCtx.drawImage(els.localVideo, 0, 0, captureCanvas.width, captureCanvas.height);
    }
  }
  canvasRafId = requestAnimationFrame(drawCanvasFrame);
}

// Returns the video track that should actually be sent to the peer.
// Call once, when the peer connection is being set up.
function getOutgoingVideoTrack() {
  if (!captureCanvas) {
    captureCanvas = document.createElement('canvas');
    captureCanvas.style.position = 'fixed';
    captureCanvas.style.left = '-9999px'; // never visible, just a draw target
    document.body.appendChild(captureCanvas);
    captureCtx = captureCanvas.getContext('2d', { alpha: false });
  }
  syncCanvasSize();
  if (!canvasDrawing) {
    canvasDrawing = true;
    drawCanvasFrame();
  }
  if (!canvasStreamObj) {
    canvasStreamObj = captureCanvas.captureStream(CAPTURE.fps);
  }
  return canvasStreamObj.getVideoTracks()[0];
}

function stopCanvasCapture() {
  canvasDrawing = false;
  if (canvasRafId) cancelAnimationFrame(canvasRafId);
  canvasRafId = null;
  canvasStreamObj = null; // force a fresh capture stream on the next call
}

const CONFIG = {
  // Your deployed signaling server (Render). Update this if you redeploy
  // to a different host.
  signalingUrl: 'wss://vcall-5ngo.onrender.com',

  audioMaxBitrateKbps: 32,   // Opus — plenty for clear speech, negligible cost
  audioMinBitrateKbps: 6,    // floor Opus can drop to under real pressure

  statsIntervalMs: 2000,
  upgradeStreakNeeded: 3,    // ~6s of sustained headroom before going up a tier
  downgradeStreakNeeded: 2,  // ~4s of sustained shortage before dropping a tier
  disableVideoStreakNeeded: 3,
  recoverFromDisabledStreakNeeded: 3,
  highLossPct: 8,            // packet loss % above this -> downgrade a tier immediately

  // Grace period after ICE reaches "connected" before we trust bandwidth
  // estimates. GCC (WebRTC's congestion control) starts conservative and
  // ramps up over a few seconds even on a fast link — without this, a
  // great connection gets misjudged as bad during startup.
  warmupGraceMs: 6000,

  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    {
      urls: 'turn:free.expressturn.com:3478',
      username: '000000002098864023',
      credential: 'NzC5d9rM4ZACkoQQgq/dGEXclr0=',
    },
  ],
};

let ws = null;
let pc = null;
let localStream = null;
let role = null; // 'offerer' | 'answerer'
let room = null;
let statsTimer = null;
let videoEnabled = true;
let currentTierIndex = 0; // 0 = best quality (HD)
let upgradeStreak = 0;
let downgradeStreak = 0;
let disableStreak = 0;
let recoverStreak = 0;
let wsReconnectAttempts = 0;
let manuallyLeft = false;
let connectionEstablishedAt = null; // set when ICE first reaches 'connected'/'completed'
let smoothedAvailKbps = null;
let micMuted = false;
let userVideoOff = false; // manual camera-off, distinct from network-forced video-off
let mediaReady = false;   // true once camera/mic permission has been granted

function setBanner(text, show = true) {
  els.banner.textContent = text;
  els.banner.classList.toggle('show', show);
}

function setLinkStatus(state, text) {
  // state: 'good' | 'warn' | 'bad' | 'idle'
  els.linkDot.className = 'status-dot' + (state !== 'idle' ? ' ' + state : '');
  els.connDot.className = 'status-dot' + (state !== 'idle' ? ' ' + state : '');
  els.linkText.textContent = text;
  els.connLabel.textContent = text;
}

// ---------------------------------------------------------------------
// Signaling (WebSocket) with reconnect-with-backoff
// ---------------------------------------------------------------------
function connectSignaling() {
  const url = CONFIG.signalingUrl;
  ws = new WebSocket(url);

  ws.onopen = () => {
    wsReconnectAttempts = 0;
    ws.send(JSON.stringify({ type: 'join', room }));
  };

  ws.onmessage = async (event) => {
    const msg = JSON.parse(event.data);

    switch (msg.type) {
      case 'joined':
        role = msg.role;
        setLinkStatus('warn', `waiting for other peer (you are ${role})`);
        break;

      case 'room-full':
        setBanner('Room is full. Try a different room name.');
        break;

      case 'ready':
        await ensurePeerConnection();
        if (role === 'offerer') await makeOffer();
        addChatMessage('Connected — chat works even if the call struggles.', 'system');
        break;

      case 'offer':
        await ensurePeerConnection();
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        applyTier(currentTierIndex); // must run after local description exists
        ws.send(JSON.stringify({ type: 'answer', sdp: pc.localDescription }));
        break;

      case 'answer':
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        break;

      case 'ice-candidate':
        if (msg.candidate) {
          try { await pc.addIceCandidate(msg.candidate); } catch (e) { /* ignore */ }
        }
        break;

      case 'chat':
        if (typeof msg.text === 'string' && msg.text.trim()) {
          showTypingIndicator(false);
          addChatMessage(msg.text, 'them');
        }
        break;

      case 'typing':
        showTypingIndicator(!!msg.typing);
        break;

      case 'peer-left':
        leaveCall('The other person left the call.');
        break;
    }
  };

  ws.onclose = () => {
    if (manuallyLeft) return;
    setLinkStatus('bad', 'signaling disconnected — retrying…');
    wsReconnectAttempts++;
    const delay = Math.min(1000 * 2 ** wsReconnectAttempts, 15000);
    setTimeout(connectSignaling, delay);
  };

  ws.onerror = () => { /* onclose will fire and handle retry */ };
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ---------------------------------------------------------------------
// Peer connection setup
// ---------------------------------------------------------------------
async function ensurePeerConnection() {
  if (pc) return;

  pc = new RTCPeerConnection({ iceServers: CONFIG.iceServers });

  localStream.getTracks().forEach((track) => {
    if (track.kind === 'video') {
      pc.addTrack(getOutgoingVideoTrack(), localStream);
    } else {
      pc.addTrack(track, localStream);
    }
  });

  pc.onicecandidate = (e) => {
    if (e.candidate) wsSend({ type: 'ice-candidate', candidate: e.candidate });
  };

  pc.ontrack = (e) => {
    els.remoteVideo.srcObject = e.streams[0];
  };

  // Update the remote video container's aspect ratio to match the actual
  // incoming video dimensions — portrait phone video gets a tall container,
  // landscape laptop video gets a wide container. Without this, the fixed
  // container shape either squashes or letter-boxes the video incorrectly.
  els.remoteVideo.addEventListener('resize', () => {
    const w = els.remoteVideo.videoWidth;
    const h = els.remoteVideo.videoHeight;
    if (w && h) {
      const remoteWrap = document.getElementById('remoteWrap');
      if (remoteWrap) {
        remoteWrap.style.aspectRatio = `${w} / ${h}`;
      }
    }
  });

  pc.oniceconnectionstatechange = () => {
    const state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      setLinkStatus('good', 'connected');
      setBanner('', false);
      // Fresh warm-up window every time we (re)connect, including after a
      // drop-and-recover — bitrate needs a moment to ramp back up and
      // shouldn't be immediately judged as "still struggling".
      connectionEstablishedAt = Date.now();
      upgradeStreak = 0;
      downgradeStreak = 0;
      smoothedAvailKbps = null;
      // Start from a mid tier on (re)connect rather than the very bottom —
      // avoids a slow crawl back up to HD on a link that's actually fine.
      currentTierIndex = Math.min(currentTierIndex, 1);
      applyTier(currentTierIndex);
    } else if (state === 'disconnected') {
      // Fires a lot on wifi that briefly drops to 0kbps. ICE often
      // recovers on its own within a few seconds — don't panic immediately.
      setLinkStatus('warn', 'link unstable…');
      setTimeout(() => {
        if (pc && pc.iceConnectionState === 'disconnected') attemptIceRestart();
      }, 4000);
    } else if (state === 'failed') {
      setLinkStatus('bad', 'reconnecting…');
      attemptIceRestart();
    } else if (state === 'checking') {
      setLinkStatus('warn', 'connecting…');
    }
  };

  startStatsLoop();
}

async function makeOffer() {
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  applyTier(currentTierIndex);
  wsSend({ type: 'offer', sdp: pc.localDescription });
}

async function attemptIceRestart() {
  if (!pc || role !== 'offerer') return; // only the offerer restarts, avoids both sides racing
  try {
    const offer = await pc.createOffer({ iceRestart: true });
    await pc.setLocalDescription(offer);
    applyTier(currentTierIndex);
    wsSend({ type: 'offer', sdp: pc.localDescription });
  } catch (e) {
    console.warn('ICE restart failed, will retry on next check', e);
  }
}

// ---------------------------------------------------------------------
// Quality tier application — resolution/framerate/bitrate all change via
// setParameters, no camera re-request needed.
// ---------------------------------------------------------------------
function applyTier(tierIndex) {
  if (!pc) return;
  const tier = QUALITY_TIERS[tierIndex];

  pc.getSenders().forEach((sender) => {
    if (!sender.track) return;
    const params = sender.getParameters();
    if (!params.encodings) params.encodings = [{}];

    if (sender.track.kind === 'video') {
      params.encodings[0].maxBitrate = tier.videoBitrateKbps * 1000;
      params.encodings[0].maxFramerate = tier.maxFramerate;
      params.encodings[0].scaleResolutionDownBy = tier.scaleResolutionDownBy;
      params.encodings[0].active = videoEnabled;
    } else if (sender.track.kind === 'audio') {
      params.encodings[0].maxBitrate = CONFIG.audioMaxBitrateKbps * 1000;
    }
    sender.setParameters(params).catch((e) => console.warn('setParameters failed', e));
  });

  els.statTier.textContent = tier.label;
}

// ---------------------------------------------------------------------
// Adaptive stats loop — measures real available bandwidth and picks the
// best quality tier that fits it.
// ---------------------------------------------------------------------
function startStatsLoop() {
  if (statsTimer) clearInterval(statsTimer);
  statsTimer = setInterval(pollStats, CONFIG.statsIntervalMs);
}

let lastBytesReceivedVideo = 0;
let lastBytesReceivedAudio = 0;
let lastStatsTime = 0;

async function pollStats() {
  if (!pc) return;
  const stats = await pc.getStats();
  let videoKbps = 0, audioKbps = 0, lossPct = 0, rtt = null, jitterMs = null;
  let availableOutgoingKbps = null;
  const now = Date.now();
  const dt = lastStatsTime ? (now - lastStatsTime) / 1000 : null;

  stats.forEach((report) => {
    if (report.type === 'inbound-rtp' && report.kind === 'video') {
      if (dt && lastBytesReceivedVideo) {
        videoKbps = ((report.bytesReceived - lastBytesReceivedVideo) * 8 / 1000) / dt;
      }
      lastBytesReceivedVideo = report.bytesReceived;
      if (report.packetsLost != null && report.packetsReceived) {
        lossPct = (report.packetsLost / (report.packetsLost + report.packetsReceived)) * 100;
      }
      if (report.jitterBufferDelay != null && report.jitterBufferEmittedCount) {
        jitterMs = (report.jitterBufferDelay / report.jitterBufferEmittedCount) * 1000;
      }
    }
    if (report.type === 'inbound-rtp' && report.kind === 'audio') {
      if (dt && lastBytesReceivedAudio) {
        audioKbps = ((report.bytesReceived - lastBytesReceivedAudio) * 8 / 1000) / dt;
      }
      lastBytesReceivedAudio = report.bytesReceived;
    }
    if (report.type === 'candidate-pair' && report.state === 'succeeded') {
      if (report.currentRoundTripTime != null) rtt = report.currentRoundTripTime * 1000;
      // This is WebRTC's own congestion-control estimate of how much
      // bandwidth is available for sending right now — the actual signal
      // we want, since inbound bitrate alone lags behind real capacity.
      if (report.availableOutgoingBitrate != null) {
        availableOutgoingKbps = report.availableOutgoingBitrate / 1000;
      }
    }
  });

  lastStatsTime = now;

  // Smooth the bandwidth estimate (simple EMA) so single noisy samples
  // don't cause tier flapping.
  if (availableOutgoingKbps != null) {
    smoothedAvailKbps = smoothedAvailKbps == null
      ? availableOutgoingKbps
      : smoothedAvailKbps * 0.7 + availableOutgoingKbps * 0.3;
  }

  // --- update UI ---
  els.statVideo.textContent = videoEnabled ? 'on' : 'off (saving bandwidth)';
  els.statAudioKbps.textContent = audioKbps ? `${audioKbps.toFixed(0)} kbps` : '–';
  els.statVideoKbps.textContent = videoKbps ? `${videoKbps.toFixed(0)} kbps` : '–';
  els.statLoss.textContent = `${lossPct.toFixed(1)}%`;
  els.statRtt.textContent = rtt != null ? `${rtt.toFixed(0)} ms` : '–';
  els.statJitter.textContent = jitterMs != null ? `${jitterMs.toFixed(0)} ms` : '–';
  els.statAvailBw.textContent = smoothedAvailKbps != null ? `${smoothedAvailKbps.toFixed(0)} kbps` : '–';

  // If the user manually turned their camera off, that takes priority —
  // don't let the adaptive network logic try to re-enable it underneath them.
  if (userVideoOff) return;

  // During warm-up right after connecting/reconnecting, bandwidth estimates
  // start conservative and ramp up — that's normal, not a bad network.
  const inWarmup = !connectionEstablishedAt || (now - connectionEstablishedAt) < CONFIG.warmupGraceMs;
  if (inWarmup || smoothedAvailKbps == null) return;

  const bottomTier = QUALITY_TIERS[QUALITY_TIERS.length - 1];
  const severelyStruggling = smoothedAvailKbps < bottomTier.minAvailKbps || lossPct > CONFIG.highLossPct * 1.5;

  // --- fully disable video only if even the lowest tier doesn't fit ---
  if (severelyStruggling) {
    disableStreak++;
    recoverStreak = 0;
    if (videoEnabled && disableStreak >= CONFIG.disableVideoStreakNeeded) {
      setVideoEnabled(false);
      setBanner('Network is very slow — video paused to protect audio quality.');
    }
    return;
  } else {
    disableStreak = 0;
    if (!videoEnabled) {
      recoverStreak++;
      if (recoverStreak >= CONFIG.recoverFromDisabledStreakNeeded) {
        setVideoEnabled(true);
        currentTierIndex = QUALITY_TIERS.length - 1; // resume at the lowest tier, then climb
        applyTier(currentTierIndex);
        setBanner('', false);
      }
      return;
    }
  }

  // --- pick the best tier that fits current bandwidth, with hysteresis ---
  const tier = QUALITY_TIERS[currentTierIndex];
  const nextBetterTier = QUALITY_TIERS[currentTierIndex - 1]; // lower index = better

  if (lossPct > CONFIG.highLossPct) {
    // Loss is a stronger, faster signal than throughput — react immediately.
    stepDownTier();
    upgradeStreak = 0;
    downgradeStreak = 0;
    return;
  }

  if (smoothedAvailKbps < tier.minAvailKbps) {
    downgradeStreak++;
    upgradeStreak = 0;
    if (downgradeStreak >= CONFIG.downgradeStreakNeeded) {
      stepDownTier();
      downgradeStreak = 0;
    }
  } else if (nextBetterTier && smoothedAvailKbps > nextBetterTier.minAvailKbps * 1.25) {
    // Require real headroom (25% above the next tier's threshold) before
    // upgrading, so we don't hover right at the edge and flap.
    upgradeStreak++;
    downgradeStreak = 0;
    if (upgradeStreak >= CONFIG.upgradeStreakNeeded) {
      stepUpTier();
      upgradeStreak = 0;
    }
  } else {
    upgradeStreak = 0;
    downgradeStreak = 0;
  }
}

function stepDownTier() {
  if (currentTierIndex < QUALITY_TIERS.length - 1) {
    currentTierIndex++;
    applyTier(currentTierIndex);
    setBanner(`Network slowed down — switched to ${QUALITY_TIERS[currentTierIndex].label} quality.`);
  }
}

function stepUpTier() {
  if (currentTierIndex > 0) {
    currentTierIndex--;
    applyTier(currentTierIndex);
    setBanner('', false);
  }
}

function setVideoEnabled(enabled) {
  videoEnabled = enabled;
  if (!localStream) return;
  localStream.getVideoTracks().forEach((t) => { t.enabled = enabled; });
  if (pc) {
    pc.getSenders().forEach((sender) => {
      if (sender.track && sender.track.kind === 'video') {
        const params = sender.getParameters();
        if (params.encodings && params.encodings[0]) {
          params.encodings[0].active = enabled;
          sender.setParameters(params).catch(() => {});
        }
      }
    });
  }
}

// ---------------------------------------------------------------------
// Manual call controls: mute, camera on/off, fullscreen
// ---------------------------------------------------------------------
function toggleMic() {
  micMuted = !micMuted;
  if (localStream) {
    localStream.getAudioTracks().forEach((t) => { t.enabled = !micMuted; });
  }
  els.micIconOn.style.display = micMuted ? 'none' : '';
  els.micIconOff.style.display = micMuted ? '' : 'none';
  els.micBtn.classList.toggle('off', micMuted);
  els.micBtn.title = micMuted ? 'Unmute microphone' : 'Mute microphone';
}

function toggleCamera() {
  userVideoOff = !userVideoOff;
  els.camIconOn.style.display = userVideoOff ? 'none' : '';
  els.camIconOff.style.display = userVideoOff ? '' : 'none';
  els.camBtn.classList.toggle('off', userVideoOff);
  els.camBtn.title = userVideoOff ? 'Turn on camera' : 'Turn off camera';

  if (userVideoOff) {
    setVideoEnabled(false);
    setBanner('', false);
  } else {
    // Resume at a conservative tier and let the adaptive logic climb back
    // up from there rather than snapping straight to HD.
    currentTierIndex = Math.max(currentTierIndex, QUALITY_TIERS.length - 1);
    setVideoEnabled(true);
    if (pc) applyTier(currentTierIndex);
  }
}

function applyFullscreenVisual(isFs) {
  els.callStage.classList.toggle('is-fullscreen', isFs);
  document.body.style.overflow = isFs ? 'hidden' : '';
  els.fsIconEnter.style.display = isFs ? 'none' : '';
  els.fsIconExit.style.display = isFs ? '' : 'none';
  els.fullscreenBtn.title = isFs ? 'Exit full screen' : 'Full screen';
  els.fsMenuLabel.textContent = isFs ? 'Exit full screen' : 'Full screen';
  if (isFs) {
    armControlsAutoHide();
  } else {
    clearTimeout(controlsHideTimer);
    els.callStage.classList.remove('controls-hidden');
  }
}

function getNativeFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement
    || document.mozFullScreenElement || document.msFullscreenElement || null;
}

function toggleFullscreen() {
  const goingFullscreen = !els.callStage.classList.contains('is-fullscreen');

  // This CSS-based toggle is what actually guarantees fullscreen works —
  // it needs no browser permission and no API support.
  applyFullscreenVisual(goingFullscreen);

  // Best-effort bonus on top: also request real browser fullscreen where
  // supported, which additionally hides the address bar. iPhone Safari
  // doesn't support this for non-video elements at all (only a bare
  // <video> tag), and a few other mobile browsers are inconsistent — when
  // unsupported this just silently does nothing, which is fine, since the
  // CSS fullscreen above already covers the whole screen regardless.
  try {
    const requestFs = els.callStage.requestFullscreen
      || els.callStage.webkitRequestFullscreen
      || els.callStage.mozRequestFullScreen
      || els.callStage.msRequestFullscreen;
    const exitFs = document.exitFullscreen
      || document.webkitExitFullscreen
      || document.mozCancelFullScreen
      || document.msExitFullscreen;

    if (goingFullscreen && requestFs) {
      requestFs.call(els.callStage)?.catch?.(() => {});
    } else if (!goingFullscreen && getNativeFullscreenElement() && exitFs) {
      exitFs.call(document)?.catch?.(() => {});
    }
  } catch (e) { /* native fullscreen unsupported here — CSS fallback already applied */ }
}

// Safety net: if native fullscreen gets exited by something other than our
// button (Esc key, Android back gesture, browser UI), keep our CSS state
// in sync with it rather than leaving stale full-screen styling behind.
function handleNativeFullscreenChange() {
  if (!getNativeFullscreenElement() && els.callStage.classList.contains('is-fullscreen')) {
    applyFullscreenVisual(false);
  }
}
['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange']
  .forEach((evt) => document.addEventListener(evt, handleNativeFullscreenChange));

// ---------------------------------------------------------------------
// Fullscreen controls auto-hide: tap the video to show/hide the controls
// bar, and it auto-hides after a few seconds of inactivity — same pattern
// as YouTube/Netflix, so the video isn't permanently covered by buttons.
// ---------------------------------------------------------------------
let controlsHideTimer = null;

function armControlsAutoHide() {
  els.callStage.classList.remove('controls-hidden');
  clearTimeout(controlsHideTimer);
  controlsHideTimer = setTimeout(() => {
    els.callStage.classList.add('controls-hidden');
  }, 3000);
}

els.callStage.addEventListener('click', (e) => {
  if (!els.callStage.classList.contains('is-fullscreen')) return;
  if (e.target.closest('.ctrl-btn')) return; // let button taps do their own thing
  if (els.callStage.classList.contains('controls-hidden')) {
    armControlsAutoHide();
  } else {
    clearTimeout(controlsHideTimer);
    els.callStage.classList.add('controls-hidden');
  }
});

// ---------------------------------------------------------------------
// Picture-in-Picture: keeps the other person visible in a floating window
// when you switch away mid-call.
//
// Only ever triggered from a direct button tap. Mobile browsers (Chrome
// Android, Safari iOS) reject requestPictureInPicture() unless it's called
// synchronously from a real user gesture — calling it from a
// 'visibilitychange' handler after the app is already backgrounded doesn't
// count and silently fails, so that path is deliberately not here.
// `autopictureinpicture` on the <video> tag (see HTML) still gives
// Chrome-based browsers automatic PiP on backgrounding without needing JS.
// ---------------------------------------------------------------------
async function togglePiP() {
  try {
    if (els.remoteVideo.webkitSupportsPresentationMode
        && typeof els.remoteVideo.webkitSetPresentationMode === 'function') {
      // Safari (iOS/macOS) path
      const inPip = els.remoteVideo.webkitPresentationMode === 'picture-in-picture';
      els.remoteVideo.webkitSetPresentationMode(inPip ? 'inline' : 'picture-in-picture');
      return;
    }
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return;
    }
    if (!els.remoteVideo.srcObject || els.remoteVideo.readyState < 2) {
      setBanner('Video isn\'t ready yet — try again in a moment.');
      return;
    }
    // Fullscreen and Picture-in-Picture are mutually exclusive — most
    // browsers reject the PiP request outright if the document is still
    // fullscreen. Since the PiP button lives inside the fullscreen
    // overlay, this was silently failing every time until now.
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
    }
    if (els.remoteVideo.paused) {
      await els.remoteVideo.play().catch(() => {});
    }
    await els.remoteVideo.requestPictureInPicture();
  } catch (e) {
    console.warn('Picture-in-Picture failed', e);
    setBanner('Picture-in-picture isn\'t available on this browser.');
  }
}

function setPipButtonState(active) {
  els.pipBtn.classList.toggle('off', active);
  els.pipBtn.title = active ? 'Exit picture-in-picture' : 'Picture-in-picture';
}

els.remoteVideo.addEventListener('enterpictureinpicture', () => setPipButtonState(true));
els.remoteVideo.addEventListener('leavepictureinpicture', () => setPipButtonState(false));
els.remoteVideo.addEventListener('webkitpresentationmodechanged', () => {
  setPipButtonState(els.remoteVideo.webkitPresentationMode === 'picture-in-picture');
});

els.pipBtn.addEventListener('click', togglePiP);

function setInCallControlsEnabled(enabled) {
  els.micBtn.disabled = !enabled;
  els.camBtn.disabled = !enabled;
  els.fullscreenBtn.disabled = !enabled;
  els.pipBtn.disabled = !enabled;
  els.switchCamBtn.disabled = !enabled;
  els.chatBtn.disabled = !enabled;
  els.moreBtn.disabled = !enabled;
  els.leaveBtn.disabled = !enabled;
}

function resetControlsUI() {
  micMuted = false;
  userVideoOff = false;
  els.micIconOn.style.display = '';
  els.micIconOff.style.display = 'none';
  els.micBtn.classList.remove('off');
  els.camIconOn.style.display = '';
  els.camIconOff.style.display = 'none';
  els.camBtn.classList.remove('off');
  if (document.fullscreenElement) document.exitFullscreen?.();
}

els.micBtn.addEventListener('click', toggleMic);
els.camBtn.addEventListener('click', toggleCamera);
els.fullscreenBtn.addEventListener('click', toggleFullscreen);

// ---------------------------------------------------------------------
// Media capture
// ---------------------------------------------------------------------
let facingMode = 'user'; // 'user' = front camera, 'environment' = back camera
let switchingCamera = false;

async function getLocalMedia() {
  const dims = getOrientationAwareCaptureSize();
  const constraints = {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1, // mono — halves audio bandwidth vs stereo, inaudible difference on calls
    },
    video: {
      facingMode: { ideal: facingMode },
      width: { ideal: dims.width },
      height: { ideal: dims.height },
      frameRate: { ideal: CAPTURE.fps, max: CAPTURE.fps },
    },
  };
  localStream = await navigator.mediaDevices.getUserMedia(constraints);
  els.localVideo.srcObject = localStream;
  updateMirrorState();
  detectMultipleCameras();
}

// Self-view is mirrored for the front camera (matches how people expect to
// see themselves — like a mirror), but NOT for the back camera, since that
// shows the outside world and mirroring it would look wrong (text/signs
// backwards, etc).
function updateMirrorState() {
  els.localVideo.classList.toggle('mirrored', facingMode === 'user');
}

// Only show the switch-camera button on devices that actually have more
// than one camera — no point offering it on a laptop with a single webcam.
async function detectMultipleCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const videoInputs = devices.filter((d) => d.kind === 'videoinput');
    els.switchCamBtn.style.display = videoInputs.length > 1 ? '' : 'none';
  } catch (e) {
    // If detection isn't possible, leave it visible — worst case a tap is
    // a harmless no-op on a single-camera device.
  }
}

async function switchCamera() {
  if (!localStream || switchingCamera) return;
  switchingCamera = true;
  els.switchCamBtn.disabled = true;

  const newFacingMode = facingMode === 'user' ? 'environment' : 'user';
  const oldTrack = localStream.getVideoTracks()[0];

  try {
    // Release the current camera BEFORE requesting the new one. Mobile
    // browsers (especially iOS Safari) generally only allow one active
    // camera session at a time — requesting a second while the first is
    // still running is a common cause of the switch silently failing.
    if (oldTrack) oldTrack.stop();

    // `exact` (not `ideal`) so this either genuinely switches cameras or
    // fails honestly — `ideal` lets the browser silently keep the current
    // camera, which caused the mirror to flip without the camera changing.
    const switchDims = getOrientationAwareCaptureSize();
    const newStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { exact: newFacingMode },
        width: { ideal: switchDims.width },
        height: { ideal: switchDims.height },
        frameRate: { ideal: CAPTURE.fps, max: CAPTURE.fps },
      },
    });
    const newTrack = newStream.getVideoTracks()[0];

    // No sender.replaceTrack() needed here — the peer connection's video
    // sender always stays on the canvas-corrected track (see
    // getOutgoingVideoTrack), which automatically reflects whatever
    // camera is currently playing in els.localVideo once we reassign it
    // below. Only the raw camera track (used for local preview + as the
    // canvas's draw source) needs swapping.

    if (oldTrack) localStream.removeTrack(oldTrack);
    localStream.addTrack(newTrack);
    els.localVideo.srcObject = localStream;

    facingMode = newFacingMode;
    updateMirrorState();

    // Re-apply current quality tier settings to the new track, and respect
    // a manual camera-off toggle if the user had turned video off.
    if (pc) applyTier(currentTierIndex);
    if (userVideoOff) setVideoEnabled(false);
  } catch (e) {
    console.warn('Camera switch failed', e);
    setBanner('This device doesn\'t have another camera to switch to.');
    // The old track was stopped before the attempt but never removed from
    // localStream on this failure path, so it was still sitting there
    // dead (readyState 'ended') — checking track *count* here always saw
    // 1 and skipped recovery, leaving a black frame. Check for an actual
    // live track instead.
    const hasLiveVideo = localStream.getVideoTracks().some((t) => t.readyState === 'live');
    if (!hasLiveVideo) {
      try {
        const restoreDims = getOrientationAwareCaptureSize();
        const restored = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: facingMode },
            width: { ideal: restoreDims.width },
            height: { ideal: restoreDims.height },
            frameRate: { ideal: CAPTURE.fps, max: CAPTURE.fps },
          },
        });
        const restoredTrack = restored.getVideoTracks()[0];
        if (oldTrack) localStream.removeTrack(oldTrack); // drop the dead track
        localStream.addTrack(restoredTrack);
        els.localVideo.srcObject = localStream;
        updateMirrorState();
        if (pc) applyTier(currentTierIndex);
        if (userVideoOff) setVideoEnabled(false);
      } catch (e2) {
        console.warn('Could not restore camera after failed switch', e2);
      }
    }
  } finally {
    switchingCamera = false;
    els.switchCamBtn.disabled = false;
  }
}

els.switchCamBtn.addEventListener('click', switchCamera);

// If the phone is rotated mid-call, adjust the live capture to match —
// otherwise the orientation would only be correct at the moment you
// joined and stay wrong (or get stretched) for the rest of the call.
// Also recreate the canvas stream so the new dimensions propagate to
// the peer connection — captureStream() locks to the canvas size at
// creation time and won't follow later canvas resizes on its own.
window.matchMedia('(orientation: portrait)').addEventListener('change', () => {
  if (!localStream) return;
  const track = localStream.getVideoTracks()[0];
  if (!track) return;
  const dims = getOrientationAwareCaptureSize();
  track.applyConstraints({
    width: { ideal: dims.width },
    height: { ideal: dims.height },
  }).then(() => {
    // Force a new canvas stream with the updated dimensions so the
    // peer connection picks up the orientation change.
    if (canvasStreamObj && pc) {
      canvasStreamObj = null; // next getOutgoingVideoTrack() will recreate
      syncCanvasSize();
      canvasStreamObj = captureCanvas.captureStream(CAPTURE.fps);
      const newCanvasTrack = canvasStreamObj.getVideoTracks()[0];
      pc.getSenders().forEach((sender) => {
        if (sender.track && sender.track.kind === 'video') {
          sender.replaceTrack(newCanvasTrack).catch(() => {});
        }
      });
    }
  }).catch(() => {});
});

els.advancedToggle.addEventListener('click', () => {
  const showing = els.advancedPanel.style.display !== 'none';
  els.advancedPanel.style.display = showing ? 'none' : '';
  els.advancedToggle.textContent = showing ? 'Connection info' : 'Hide connection info';
});

// ---------------------------------------------------------------------
// Chat — sent over the signaling WebSocket (not a WebRTC data channel).
// That's deliberate: the signaling connection already reconnects on its
// own with backoff and is independent of the peer connection's state, so
// messages can still get through during exactly the kind of unstable
// network / struggling video conditions this was built for.
// ---------------------------------------------------------------------
let chatUnread = 0;

function addChatMessage(text, kind) {
  const el = document.createElement('div');
  el.className = 'chat-msg ' + kind;
  el.textContent = text; // textContent, never innerHTML — no HTML injection from the other peer
  els.chatMessages.appendChild(el);
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;

  if (kind === 'them' && !els.chatPanel.classList.contains('open')) {
    chatUnread++;
    els.chatBadge.textContent = String(chatUnread);
    els.chatBadge.style.display = 'flex';
  }
}

function toggleChat() {
  const open = els.chatPanel.classList.toggle('open');
  if (open) {
    chatUnread = 0;
    els.chatBadge.style.display = 'none';
    els.chatInput.focus();
  }
}

function sendChatMessage() {
  const text = els.chatInput.value.trim();
  if (!text) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    addChatMessage('Not connected — message not sent.', 'system');
    return;
  }
  stopSendingTyping();
  wsSend({ type: 'chat', text });
  addChatMessage(text, 'me');
  els.chatInput.value = '';
}

function resetChat() {
  els.chatMessages.innerHTML = '';
  els.chatPanel.classList.remove('open');
  chatUnread = 0;
  els.chatBadge.style.display = 'none';
  clearTimeout(typingSendTimer);
  clearTimeout(typingReceivedTimer);
  typingSentState = false;
  els.chatTypingIndicator.style.display = 'none';
}

els.chatBtn.addEventListener('click', toggleChat);
els.chatCloseBtn.addEventListener('click', toggleChat);
els.chatSendBtn.addEventListener('click', sendChatMessage);
els.chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendChatMessage();
});

// ---------------------------------------------------------------------
// Typing indicator — same signaling channel as chat, same reasoning:
// works independently of the call's own connection health.
// ---------------------------------------------------------------------
let typingSentState = false;
let typingSendTimer = null;
let typingReceivedTimer = null;

els.chatInput.addEventListener('input', () => {
  if (!typingSentState) {
    typingSentState = true;
    wsSend({ type: 'typing', typing: true });
  }
  clearTimeout(typingSendTimer);
  typingSendTimer = setTimeout(() => {
    typingSentState = false;
    wsSend({ type: 'typing', typing: false });
  }, 2000);
});

function stopSendingTyping() {
  clearTimeout(typingSendTimer);
  if (typingSentState) {
    typingSentState = false;
    wsSend({ type: 'typing', typing: false });
  }
}

function showTypingIndicator(isTyping) {
  clearTimeout(typingReceivedTimer);
  els.chatTypingIndicator.style.display = isTyping ? '' : 'none';
  if (isTyping) {
    // Failsafe in case a 'stop typing' message is ever lost — don't leave
    // the indicator stuck on forever.
    typingReceivedTimer = setTimeout(() => {
      els.chatTypingIndicator.style.display = 'none';
    }, 4000);
  }
}

// ---------------------------------------------------------------------
// "More" options popover — fullscreen / picture-in-picture / switch
// camera live inside here instead of the main bar, so the main row (mic,
// camera, chat, more, leave) stays short enough to actually fit on a
// phone screen instead of overflowing off the edge.
// ---------------------------------------------------------------------
function closeMoreMenu() {
  els.moreMenu.classList.remove('open');
}

els.moreBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  els.moreMenu.classList.toggle('open');
});

// Any tap on an item inside the menu closes it afterward (the item's own
// handler — toggleFullscreen/togglePiP/switchCamera — already ran first,
// since it's bound directly on the button and fires before this bubbles up).
els.moreMenu.addEventListener('click', () => closeMoreMenu());

document.addEventListener('click', (e) => {
  if (!els.moreMenu.classList.contains('open')) return;
  if (els.moreBtn.contains(e.target) || els.moreMenu.contains(e.target)) return;
  closeMoreMenu();
});

// Some browsers (particularly iOS Safari, and Chrome in certain embedded
// webviews) don't reliably show the permission prompt automatically, or
// silently fail if the request isn't tied directly to a user tap. This
// gives people an explicit, unambiguous button to trigger it — and shows
// a live camera preview immediately as confirmation it worked, before
// they've even entered a room name.
async function requestPermissions() {
  if (mediaReady) return true;
  els.permBtn.disabled = true;
  els.permBtn.textContent = 'Requesting…';
  setBanner('', false);

  try {
    await getLocalMedia();
    mediaReady = true;
    els.permBtn.textContent = 'Camera & mic ready ✓';
    els.permBtn.classList.add('secondary');
    return true;
  } catch (e) {
    els.permBtn.disabled = false;
    els.permBtn.textContent = 'Allow camera & microphone';

    if (e.name === 'NotAllowedError' || e.name === 'PermissionDeniedError') {
      setBanner('Camera/mic access is blocked. Open your browser\'s site settings for this page, allow Camera and Microphone, then click the button again.');
    } else if (e.name === 'NotFoundError' || e.name === 'DevicesNotFoundError') {
      setBanner('No camera or microphone was found on this device.');
    } else if (e.name === 'NotReadableError') {
      setBanner('Camera/mic is already in use by another app. Close it and try again.');
    } else {
      setBanner('Could not access camera/mic: ' + e.message);
    }
    return false;
  }
}

els.permBtn.addEventListener('click', requestPermissions);

// ---------------------------------------------------------------------
// UI wiring
// ---------------------------------------------------------------------
els.joinBtn.addEventListener('click', async () => {
  room = els.roomId.value.trim();
  if (!room) { setBanner('Enter a room name first.'); return; }

  if (!mediaReady) {
    const ok = await requestPermissions();
    if (!ok) return;
  }

  manuallyLeft = false;
  els.joinBtn.disabled = true;
  setInCallControlsEnabled(true);
  setLinkStatus('warn', 'connecting to signaling server…');
  connectSignaling();
});

function leaveCall(bannerMessage) {
  manuallyLeft = true;
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  if (statsTimer) clearInterval(statsTimer);
  stopCanvasCapture();
  if (pc) { pc.close(); pc = null; }
  if (ws) { ws.close(); ws = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  els.localVideo.srcObject = null;
  els.remoteVideo.srcObject = null;
  const remoteWrap = document.getElementById('remoteWrap');
  if (remoteWrap) remoteWrap.style.aspectRatio = '';
  els.joinBtn.disabled = false;
  els.leaveBtn.disabled = true;
  setInCallControlsEnabled(false);
  resetControlsUI();
  resetChat();
  mediaReady = false;
  els.permBtn.disabled = false;
  els.permBtn.textContent = 'Allow camera & microphone';
  els.permBtn.classList.remove('secondary');
  facingMode = 'user';
  currentTierIndex = 0;
  connectionEstablishedAt = null;
  smoothedAvailKbps = null;
  setLinkStatus('idle', 'not connected');
  setBanner(bannerMessage || '', !!bannerMessage);
}

els.leaveBtn.addEventListener('click', () => leaveCall());