/* Client audio only: signaling is scoped by the host; OMP owns provider credentials and delegation. */
(() => {
  'use strict';
  function mount({ post, container }) {
    let tabId, generation, captureId, peer, disposed = false;
    const status = document.createElement('div');
    const transcript = document.createElement('div');
    const levels = document.createElement('span');
    status.setAttribute('role', 'status');
    container.append(status, transcript, levels);
    container.hidden = true;

    function reply(p, action) {
      post({type:'voicePeer', tabId:p.tabId, generation:p.generation, captureId:p.captureId, ...action});
    }
    function release(p, reason) {
      if (peer !== p) return;
      peer = undefined; clearTimeout(p.timer);
      if (p.stream) for (const track of p.stream.getTracks()) { track.onended = null; track.stop(); }
      if (p.channel) { p.channel.onerror = p.channel.onclose = null; p.channel.close(); }
      if (p.pc) { p.pc.onconnectionstatechange = p.pc.ontrack = null; p.pc.close(); }
      if (p.audio) {
        p.audio.pause();
        for (const track of p.audio.srcObject?.getTracks() || []) track.stop();
        p.audio.srcObject = null; p.audio.remove();
      }
      if (reason !== undefined) reply(p,{action:'closed',reason});
    }
    const fail = (p, error) => release(p, `Client voice: ${error?.message || String(error)}`);
    async function prepare(p) {
      try {
        if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection !== 'function') {
          throw Error('This webview does not allow microphone access or WebRTC. Check device permissions and webview policy.');
        }
        const stream = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true}, video:false});
        if (peer !== p) { for (const track of stream.getTracks()) track.stop(); return; }
        p.stream = stream;
        const track = stream.getAudioTracks()[0];
        if (!track) throw Error('No microphone audio track was provided.');
        track.onended = () => release(p, 'Client microphone disconnected.');
        const pc = p.pc = new RTCPeerConnection();
        const sender = pc.addTransceiver(track, {direction:'sendrecv', streams:[stream]});
        const codecs = globalThis.RTCRtpSender?.getCapabilities?.('audio')?.codecs;
        if (codecs && sender.setCodecPreferences) {
          const opus = codecs.filter(codec => codec.mimeType.toLowerCase() === 'audio/opus');
          if (!opus.length) throw Error('The client does not support WebRTC Opus audio.');
          sender.setCodecPreferences(opus);
        }
        const channel = p.channel = pc.createDataChannel('oai-events');
        channel.onclose = () => release(p, 'Client voice data channel closed.');
        channel.onerror = event => fail(p, event.error || 'WebRTC data channel failed.');
        pc.onconnectionstatechange = () => {
          const state = pc.connectionState;
          if (state === 'connected') clearTimeout(p.timer);
          else if (state === 'failed' || state === 'closed' || state === 'disconnected') release(p, `Client WebRTC connection ${state}.`);
        };
        pc.ontrack = ({track: remote, streams}) => {
          if (peer !== p || remote.kind !== 'audio') return;
          const audio = p.audio ??= document.createElement('audio');
          audio.autoplay = true;
          audio.srcObject = streams[0] || new MediaStream([remote]);
          void audio.play().catch(error => fail(p, error));
        };
        const offer = await pc.createOffer();
        if (peer !== p) return;
        await pc.setLocalDescription(offer);
        if (peer !== p) return;
        const sdpOffer = pc.localDescription.sdp;
        if (!/^a=rtpmap:\d+ opus\/48000/im.test(sdpOffer)) throw Error('The client did not negotiate an Opus audio track.');
        reply(p,{action:'offer',sdpOffer});
      } catch (error) { fail(p,error); }
    }
    async function answer(p, sdp) {
      try {
        p.timer = setTimeout(() => release(p,'WebRTC audio did not connect. Check client network and webview policy.'),30_000);
        await p.pc.setRemoteDescription({type:'answer',sdp});
      } catch (error) { fail(p,error); }
    }
    function clearStatus() {
      captureId = undefined;
      status.textContent = transcript.textContent = levels.textContent = '';
      container.hidden = true;
    }
    function leave() { if (peer) release(peer,'Client voice stopped because its view closed.'); }
    function visibility() {
      if (document.hidden) { leave(); clearStatus(); }
    }
    globalThis.addEventListener('pagehide',leave);
    document.addEventListener('visibilitychange',visibility);
    return {
      bind(nextTabId,nextGeneration) {
        if (nextTabId === tabId && nextGeneration === generation) return;
        leave(); tabId = nextTabId; generation = nextGeneration; clearStatus();
      },
      receive(m) {
        if (disposed || m?.type !== 'voice' || typeof m.captureId !== 'string') return;
        const local = peer && peer.tabId === m.tabId && peer.generation === m.generation && peer.captureId === m.captureId ? peer : undefined;
        const active = m.tabId === tabId && m.generation === generation;
        if (m.action === 'close') {
          if (local) release(local);
          if (active && m.captureId === captureId) clearStatus();
          return;
        }
        if (m.action === 'prepare') {
          if (local) return;
          if (!active || document.hidden || peer) { reply(m,{action:'closed',reason:'The originating voice view is no longer active.'}); return; }
          peer = {tabId,generation,captureId:m.captureId}; void prepare(peer); return;
        }
        if (!active) return;
        if (m.action === 'answer' && local?.pc && !local.timer && typeof m.sdpAnswer === 'string') void answer(local,m.sdpAnswer);
        else if (m.action === 'mute' && local && typeof m.muted === 'boolean') {
          for (const track of local.stream?.getAudioTracks() || []) track.enabled = !m.muted;
        } else if (m.action === 'state') {
          captureId = m.captureId;
          const label = m.mode === 'dictation' ? 'Draft dictation (OMP microphone)' : m.mode === 'host' ? 'Live voice (OMP audio)' : 'Live voice (this device)';
          status.textContent = `${label}: ${m.phase}`; transcript.textContent = m.transcript;
          container.hidden = false;
        } else if (m.action === 'levels' && m.captureId === captureId) {
          levels.textContent = `Mic ${Math.round(m.input * 100)}% · Speaker ${Math.round(m.output * 100)}%`;
        }
      },
      dispose() {
        disposed = true; leave(); clearStatus(); container.replaceChildren();
        globalThis.removeEventListener('pagehide',leave); document.removeEventListener('visibilitychange',visibility);
      },
    };
  }
  globalThis.ompVoice = {mount};
})();
