export class WebRtcMesh {
  constructor({iceConfig, participantId, send}) {
    this.iceConfig = iceConfig;
    this.participantId = participantId;
    this.send = send;
    this.peers = new Map();
    this.localTracks = new Map();
    this.remoteRoles = new Map();
    this.remoteTracks = new Map();
    this.movieQuality = "auto";
    this.movieQualityByPeer = new Map();
    this.senderUpdates = new WeakMap();
  }

  getPeer(peerId) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const peer = new RTCPeerConnection(this.iceConfig);
    peer.polite = this.participantId.localeCompare(peerId) > 0;
    peer.makingOffer = false;
    peer.ignoreOffer = false;
    peer.isSettingRemoteAnswerPending = false;
    peer.iceRestarted = false;
    peer.pendingCandidates = [];
    this.peers.set(peerId, peer);

    peer.onicecandidate = event => {
      if (event.candidate) {
        this.send({
          type: "ice",
          to: peerId,
          candidate: event.candidate.toJSON?.() || event.candidate,
        });
      }
    };
    peer.ontrack = event => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      const streamId = stream.id;
      const tracks = this.remoteTracks.get(peerId) || new Map();
      tracks.set(event.track.id, {track: event.track, stream});
      this.remoteTracks.set(peerId, tracks);
      this.dispatchTrack(peerId, event.track, stream, this.remoteRoles.get(peerId)?.get(streamId));
    };
    peer.onnegotiationneeded = async () => {
      try {
        peer.makingOffer = true;
        if (peer.signalingState !== "stable") return;
        await peer.setLocalDescription();
        this.send({type: peer.localDescription.type, to: peerId, sdp: peer.localDescription});
      } catch (error) {
        window.dispatchEvent(new CustomEvent("webrtc-error", {detail:{peerId, error}}));
      } finally {
        peer.makingOffer = false;
      }
    };
    peer.onconnectionstatechange = () => {
      window.dispatchEvent(new CustomEvent("peer-state", {
        detail:{peerId, state:peer.connectionState},
      }));
      if (peer.connectionState === "failed" && !peer.polite &&
          !peer.iceRestarted && peer.signalingState === "stable") {
        peer.iceRestarted = true;
        peer.restartIce();
      }
    };

    for (const {track, stream, role} of this.localTracks.values()) {
      this.announceRole(peerId, stream, role);
      const sender = peer.addTrack(track, stream);
      this.configureSender(peerId, sender, track, role);
    }
    return peer;
  }

  announceRole(peerId, stream, role) {
    this.send({type:"media_role", to:peerId, stream_id:stream.id, role});
  }

  dispatchTrack(peerId, track, stream, role) {
    window.dispatchEvent(new CustomEvent("remote-track", {
      detail:{peerId, track, stream, role:role || "unknown"},
    }));
  }

  setRemoteRole(peerId, streamId, role) {
    const roles = this.remoteRoles.get(peerId) || new Map();
    roles.set(streamId, role);
    this.remoteRoles.set(peerId, roles);
    for (const {track, stream} of this.remoteTracks.get(peerId)?.values() || []) {
      if (stream.id === streamId) this.dispatchTrack(peerId, track, stream, role);
    }
  }

  async addPendingIce(peer) {
    const candidates = peer.pendingCandidates.splice(0);
    for (const candidate of candidates) {
      await peer.addIceCandidate(candidate);
    }
  }

  async handleDescription(from, description) {
    const peer = this.getPeer(from);
    const readyForOffer = !peer.makingOffer &&
      (peer.signalingState === "stable" || peer.isSettingRemoteAnswerPending);
    const collision = description.type === "offer" && !readyForOffer;
    peer.ignoreOffer = !peer.polite && collision;
    if (peer.ignoreOffer) return;

    if (collision && peer.polite) {
      await peer.setLocalDescription({type:"rollback"});
    }
    peer.isSettingRemoteAnswerPending = description.type === "answer";
    try {
      await peer.setRemoteDescription(description);
    } finally {
      peer.isSettingRemoteAnswerPending = false;
    }
    await this.addPendingIce(peer);

    if (description.type === "offer") {
      await peer.setLocalDescription();
      this.send({type:"answer", to:from, sdp:peer.localDescription});
    }
  }

  async handleIce(from, candidate) {
    const peer = this.getPeer(from);
    if (!candidate) return;
    if (peer.remoteDescription) {
      try {
        await peer.addIceCandidate(candidate);
      } catch (error) {
        if (!peer.ignoreOffer) throw error;
      }
    } else {
      peer.pendingCandidates.push(candidate);
    }
  }

  addLocalTracks(stream, role) {
    for (const track of stream.getTracks()) {
      this.localTracks.set(track.id, {track, stream, role});
    }
    for (const [peerId, peer] of this.peers) {
      const existing = new Set(peer.getSenders().map(sender=>sender.track?.id));
      for (const track of stream.getTracks()) {
        if (!existing.has(track.id)) {
          this.announceRole(peerId, stream, role);
          const sender = peer.addTrack(track, stream);
          this.configureSender(peerId, sender, track, role);
        }
      }
    }
  }

  configureSender(peerId, sender, track, role) {
    if (role !== "movie" && role !== "screen") return;
    const previous = this.senderUpdates.get(sender) || Promise.resolve();
    const update = previous.catch(()=>{}).then(()=>this.applySenderParameters(peerId, sender, track, role));
    this.senderUpdates.set(sender, update);
    return update;
  }

  async applySenderParameters(peerId, sender, track, role) {
    const peer = this.peers.get(peerId);
    if (peer && !await this.waitForNegotiatedSender(peer, sender)) return;
    const parameters = sender.getParameters?.();
    if (!parameters?.encodings?.length) return;
    const quality = role === "screen"
      ? "original"
      : this.movieQualityByPeer.get(peerId) || this.movieQuality;
    const [maxHeight, maxBitrate] = ({
      auto: [Infinity, 12_000_000],
      original: [Infinity, 16_000_000],
      "1080p": [1080, 10_000_000],
      "720p": [720, 6_000_000],
      "480p": [480, 3_000_000],
    })[quality];
    const targetBitrate = role === "screen" && track.kind === "video"
      ? 20_000_000
      : maxBitrate;
    const sourceHeight = track.getSettings?.().height || maxHeight;
    const scale = Number.isFinite(maxHeight) ? Math.max(1, sourceHeight / maxHeight) : 1;
    for (let attempt = 0; attempt < 2; attempt++) {
      const currentParameters = attempt === 0 ? parameters : sender.getParameters();
      if (role === "screen" && "degradationPreference" in currentParameters) {
        currentParameters.degradationPreference = "maintain-resolution";
      }
      if (track.kind === "audio") {
        currentParameters.encodings.forEach(encoding=>encoding.maxBitrate=256_000);
      } else {
        currentParameters.encodings.forEach(encoding=>{
          encoding.maxBitrate = targetBitrate;
          encoding.scaleResolutionDownBy = scale;
        });
      }
      try {
        await sender.setParameters(currentParameters);
        return;
      } catch (error) {
        if (attempt === 0 && error.name === "InvalidModificationError") {
          if (peer && !await this.waitForNegotiatedSender(peer, sender)) return;
          continue;
        }
        window.dispatchEvent(new CustomEvent("webrtc-error", {
          detail:{peerId, error, kind:track.kind, quality},
        }));
        return;
      }
    }
  }

  waitForNegotiatedSender(peer, sender) {
    const isNegotiated = () => peer.getTransceivers?.()
      .some(transceiver=>transceiver.sender === sender && transceiver.currentDirection !== null);
    if (peer.signalingState === "stable" && isNegotiated()) return Promise.resolve(true);
    return new Promise(resolve=>{
      const check = () => {
        if (peer.signalingState === "closed") {
          peer.removeEventListener?.("signalingstatechange", check);
          resolve(false);
        } else if (peer.signalingState === "stable" && isNegotiated()) {
          peer.removeEventListener?.("signalingstatechange", check);
          resolve(true);
        }
      };
      peer.addEventListener?.("signalingstatechange", check);
      check();
    });
  }

  async setMovieQualityForPeer(peerId, quality) {
    if (!["auto", "original", "1080p", "720p", "480p"].includes(quality)) return;
    this.movieQualityByPeer.set(peerId, quality);
    const peer = this.peers.get(peerId);
    if (!peer) return;
    const updates = [];
    for (const {track, role} of this.localTracks.values()) {
      if (role !== "movie" && role !== "screen") continue;
      const sender = peer.getSenders().find(item=>item.track?.id === track.id);
      if (sender) updates.push(this.configureSender(peerId, sender, track, role));
    }
    await Promise.all(updates);
  }

  async setMovieQuality(quality) {
    if (!["auto", "original", "1080p", "720p", "480p"].includes(quality)) return;
    this.movieQuality = quality;
    this.movieQualityByPeer.clear();
    await Promise.all([...this.peers.keys()].map(peerId=>this.setMovieQualityForPeer(peerId, quality)));
  }

  async removeLocalTracks(role) {
    const removed = [...this.localTracks.values()].filter(item=>item.role === role);
    for (const [trackId, item] of this.localTracks) {
      if (item.role === role) this.localTracks.delete(trackId);
    }
    const replacements = [];
    for (const peer of this.peers.values()) {
      for (const sender of peer.getSenders()) {
        if (removed.some(item=>item.track.id === sender.track?.id)) {
          replacements.push(sender.replaceTrack(null));
        }
      }
    }
    await Promise.all(replacements);
  }

  setTrackEnabled(role, enabled) {
    for (const {track, role:trackRole} of this.localTracks.values()) {
      if (trackRole === role) {
        track.enabled = enabled;
      }
    }
  }

  close(peerId) {
    this.peers.get(peerId)?.close();
    this.peers.delete(peerId);
    this.movieQualityByPeer.delete(peerId);
    this.remoteRoles.delete(peerId);
    this.remoteTracks.delete(peerId);
  }

  closeAll() {
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.localTracks.clear();
    this.movieQualityByPeer.clear();
    this.remoteRoles.clear();
    this.remoteTracks.clear();
  }
}
