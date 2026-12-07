import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { SessionManager } from './sessionManager';
import type { OmpRpcEvent } from './types';

type Mode = 'dictation' | 'host' | 'client';
type Scope = { tabId: string; generation: number; captureId: string };
type ViewAction =
  | { action: 'prepare' | 'close' }
  | { action: 'answer'; sdpAnswer: string }
  | { action: 'mute'; muted: boolean }
  | { action: 'state'; mode: Mode; phase: string; transcript: string }
  | { action: 'levels'; input: number; output: number };
export type VoiceViewMessage = Scope & { type: 'voice' } & ViewAction;
export type VoicePeerMessage = Scope & { type: 'voicePeer' } & (
  | {action: 'offer'; sdpOffer: string} | {action: 'closed'; reason: string}
);
interface Options {
  tabId: string;
  session: Pick<SessionManager, 'generation' | 'call'>;
  visible(): boolean;
  post(message: VoiceViewMessage): void;
  insertDraft(tabId: string, generation: number, text: string): void;
  notify(reason: string): void;
}
interface Capture extends Scope {
  mode: Mode; phase: string; transcript: string; muted: boolean;
  admitted: boolean; stopping?: 'pending' | 'unconfirmed';
  offerTimer?: NodeJS.Timeout; levelTimer?: NodeJS.Timeout; levels?: {input: number; output: number};
}
const DICTATION_MS = 600_000;
const LIVE_MS = 60_000;
const MODES = [
  { id: 'dictation', label: 'Dictate into this draft', description: 'Microphone on the OMP machine; never sends the draft.' },
  { id: 'host', label: 'Live voice on the OMP machine', description: 'Microphone and speakers on the machine running OMP.' },
  { id: 'client', label: 'Live voice on this device (WebRTC)', description: 'Use this VS Code client’s microphone and speakers.' },
] as const;
const PERMISSION = {
  dictation: 'Use the microphone on the machine running OMP (possibly remote) for this draft? The configured speech engine may download a model or send audio to a paid transcription service. The draft will not be sent.',
  host: 'Use the microphone and speakers on the machine running OMP (possibly remote)? Live voice streams to OMP’s configured realtime provider, may incur charges, and can delegate work to this session.',
  client: 'Use this VS Code client’s microphone and speakers? WebRTC streams your audio to OMP’s realtime provider, not the OMP machine’s microphone. Live voice may incur charges and delegate work to this session.',
};
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Owns one connection's opt-in capture. The renderer has no generic RPC capability. */
export class VoiceController {
  private capture?: Capture;
  private epoch = 0;
  private disposed = false;
  constructor(private readonly options: Options) {}

  async open(): Promise<void> {
    const { session, visible, notify } = this.options;
    if (this.disposed || !visible()) return;
    if (!vscode.workspace.isTrusted) { notify('Voice capture requires a trusted workspace.'); return; }
    const generation = session.generation, epoch = this.epoch;
    if (this.capture && this.capture.generation !== generation) this.finish(this.capture);
    const c = this.capture;
    const valid = () => !this.disposed && generation === session.generation && epoch === this.epoch && visible() && this.capture === c && vscode.workspace.isTrusted;
    if (c) {
      const items: Array<vscode.QuickPickItem & ({id:'stop'} | {id:'mute'; muted:boolean})> = [
        {id:'stop', label: c.mode === 'dictation' ? 'Stop and insert in originating draft' : 'Stop live voice'},
      ];
      if (c.mode !== 'dictation' && c.admitted && !c.stopping) items.push({
        id:'mute', muted:!c.muted, label:c.muted ? 'Unmute microphone' : 'Mute microphone',
      });
      const action = await vscode.window.showQuickPick(items,{title:`OMP Voice — ${c.phase}`});
      if (!action || !valid()) return;
      if (action.id === 'stop') await this.stop(c);
      else if (!c.stopping) await this.setMuted(c,action.muted);
      return;
    }
    const choice = await vscode.window.showQuickPick(MODES, {title:'OMP Voice — choose audio device'});
    if (!choice || !valid()) return;
    const yes = 'Start capture';
    if (await vscode.window.showWarningMessage(PERMISSION[choice.id], {modal:true}, yes) !== yes || !valid()) return;
    const next: Capture = {tabId:this.options.tabId, generation, captureId:randomUUID(), mode:choice.id,
      phase:'starting', transcript:'', muted:false, admitted:false};
    this.epoch++;
    this.capture = next;
    this.show(next);
    if (next.mode === 'client') {
      next.offerTimer = setTimeout(() => {
        if (!this.current(next)) return;
        notify('This client did not provide a WebRTC offer (microphone permission or webview policy).');
        void this.stop(next);
      }, LIVE_MS);
      this.send(next,{action:'prepare'});
    } else {
      await this.startNative(next);
    }
  }

  async handleMessage(message: VoicePeerMessage): Promise<void> {
    const c = this.capture;
    if (message?.type !== 'voicePeer' || !c || c.mode !== 'client' || !this.current(c) ||
      message.tabId !== c.tabId || message.generation !== c.generation || message.captureId !== c.captureId || c.stopping) return;
    if (message.action === 'closed') {
      if (typeof message.reason === 'string' && message.reason) this.options.notify(message.reason.slice(0,1024));
      await this.stop(c);
    } else if (message.action === 'offer' && !c.admitted) {
      clearTimeout(c.offerTimer);
      if (!this.options.visible() || !vscode.workspace.isTrusted) { await this.stop(c); return; }
      const offer = message.sdpOffer;
      if (typeof offer !== 'string' || offer.length > 128 * 1024 || !/^v=0\r?\n/.test(offer)
        || offer.match(/^m=/gm)?.length !== 2 || !/^m=audio /m.test(offer)
        || !/^a=sendrecv\r?$/m.test(offer) || !/^a=rtpmap:\d+ opus\/48000/im.test(offer)
        || !/^m=application .* webrtc-datachannel\r?$/m.test(offer)) {
        this.options.notify('The client did not provide a valid WebRTC audio offer.'); await this.stop(c); return;
      }
      await this.startNative(c, offer);
    }
  }

  private async startNative(c: Capture, sdpOffer?: string): Promise<void> {
    c.admitted = true;
    const cmd = c.mode === 'dictation' ? {type:'dictation_start',captureId:c.captureId}
      : c.mode === 'client' ? {type:'live_connect',sdpOffer} : {type:'live_start'};
    try {
      const data = await this.options.session.call<{sdpAnswer?: string}>(cmd, c.mode === 'dictation' ? DICTATION_MS : LIVE_MS);
      if (!this.current(c) || c.stopping) return;
      if (c.mode === 'client') {
        if (!data?.sdpAnswer || typeof data.sdpAnswer !== 'string') {
          this.options.notify('OMP did not return a WebRTC SDP answer.'); await this.stop(c); return;
        }
        this.send(c,{action:'answer',sdpAnswer:data.sdpAnswer});
      }
      if (c.phase === 'starting') { c.phase = c.mode === 'dictation' ? 'recording' : 'connected'; this.show(c); }
    } catch (error) {
      if (!this.current(c) || c.stopping) return;
      const reason = errorText(error);
      this.options.notify(reason);
      // A deadline is not a cancellation. A definitive refusal (e.g. another owner's live session)
      // did not start our capture, so must not stop someone else's.
      if (reason === `Timed out waiting for ${cmd.type} response`) await this.stop(c); else this.finish(c);
    }
  }

  private async setMuted(c: Capture, muted: boolean): Promise<void> {
    // Mute the client immediately; only enable its microphone again on server acknowledgement.
    if (muted && c.mode === 'client') this.send(c,{action:'mute',muted:true});
    try {
      const result = await this.options.session.call<{muted:boolean}>({type:'live_mute',muted});
      if (!this.current(c) || c.stopping) return;
      if (typeof result?.muted !== 'boolean') throw Error('OMP returned no mute state.');
      c.muted = result.muted;
      if (c.mode === 'client') this.send(c,{action:'mute',muted:c.muted});
      if (c.muted || c.phase === 'muted') c.phase = c.muted ? 'muted' : 'listening';
      this.show(c);
    } catch (error) {
      if (!this.current(c) || c.stopping) return;
      this.options.notify(errorText(error));
      if (c.mode === 'client') await this.stop(c);
    }
  }

  private async stop(c: Capture): Promise<void> {
    if (!this.current(c) || c.stopping === 'pending') return;
    c.stopping = 'pending'; clearTimeout(c.offerTimer); clearTimeout(c.levelTimer);
    if (c.mode === 'client') this.send(c,{action:'close'});
    if (!c.admitted) { this.finish(c); return; }
    c.phase = c.mode === 'dictation' ? 'transcribing' : 'stopping'; this.show(c);
    try {
      const result = await this.options.session.call<{text?:string}>({type:c.mode === 'dictation' ? 'dictation_stop' : 'live_stop'}, c.mode === 'dictation' ? DICTATION_MS : LIVE_MS);
      if (this.current(c)) this.finish(c,result?.text);
    } catch (error) {
      if (!this.current(c)) return;
      // Keep the capture correlation alive: the terminal event can still deliver a late flush.
      c.stopping = 'unconfirmed'; c.phase = 'stop not confirmed'; this.show(c); this.options.notify(errorText(error));
    }
  }

  handleEvent(event: OmpRpcEvent): void {
    const c = this.capture;
    if (!c || !this.current(c) || !c.admitted) return;
    if (c.mode === 'dictation') {
      if (event.captureId !== c.captureId) return;
      if (event.type === 'dictation_end') {
        this.finish(c,event.text); if (typeof event.error === 'string') this.options.notify(event.error); return;
      }
      if (event.type === 'dictation_state' && typeof event.state === 'string') c.phase = event.state;
      else if (event.type === 'dictation_transcript' && typeof event.text === 'string') c.transcript = event.text;
      else return;
      this.show(c); return;
    }
    switch (event.type) {
      case 'live_end': this.finish(c); if (typeof event.error === 'string') this.options.notify(event.error); break;
      case 'live_phase':
        if (typeof event.phase !== 'string') break;
        c.phase = event.phase;
        // Errors precede live_end. Neither errors nor unknown phases authorize re-opening a muted track.
        if (c.phase === 'muted' || c.phase === 'listening' || c.phase === 'working' || c.phase === 'speaking') {
          const muted = c.phase === 'muted';
          if (c.mode === 'client' && !c.stopping && c.muted !== muted) this.send(c,{action:'mute', muted});
          c.muted = muted;
        }
        this.show(c); break;
      case 'live_transcript':
        if ((event.role === 'user' || event.role === 'assistant') && typeof event.text === 'string') {
          c.transcript = `${event.role}: ${event.text}`; this.show(c);
        }
        break;
      case 'live_levels':
        if (c.stopping || c.mode === 'client' || !this.options.visible() || typeof event.input !== 'number' || typeof event.output !== 'number') break;
        c.levels = {input:event.input,output:event.output};
        c.levelTimer ??= setTimeout(() => {
          c.levelTimer = undefined;
          if (this.current(c) && this.options.visible() && c.levels) this.send(c,{action:'levels',...c.levels});
        }, 100);
    }
  }

  private current(c: Capture): boolean { return this.capture === c && this.options.session.generation === c.generation; }
  private send(c: Capture, action: ViewAction): void {
    this.options.post({type:'voice',tabId:c.tabId,generation:c.generation,captureId:c.captureId,...action});
  }
  private show(c: Capture): void {
    if (this.options.visible()) this.send(c,{action:'state',mode:c.mode,phase:c.phase,transcript:c.transcript});
  }
  private finish(c: Capture, text?: unknown): void {
    if (this.capture !== c) return;
    this.capture = undefined; clearTimeout(c.levelTimer); clearTimeout(c.offerTimer);
    this.send(c,{action:'close'});
    if (c.mode === 'dictation' && c.generation === this.options.session.generation && typeof text === 'string' && text.trim()) this.options.insertDraft(c.tabId,c.generation,text);
  }
  reveal(): void {
    const c = this.capture;
    if (c && this.current(c)) this.show(c);
    else if (c) this.finish(c);
  }
  disconnect(): void {
    this.epoch++;
    const c = this.capture;
    if (c && this.current(c)) void this.stop(c);
    else if (c) this.finish(c);
  }
  dispose(): void {
    this.disposed = true; this.disconnect();
    if (this.capture) this.finish(this.capture);
  }
}
