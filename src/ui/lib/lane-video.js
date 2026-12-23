// The picture on the lane (shared/lane.js): the desk's screen made small enough to travel
// through a meeting server, and shown again on the visiting side.

const CODECS = [
  { name: 'vp9', id: 1, codec: 'vp09.00.40.08' },
  { name: 'vp8', id: 2, codec: 'vp8' },
  { name: 'jpeg', id: 3, codec: '' }, // whole pictures, for a device that can decode neither
];

// What each picture setting means on the lane: the width in pixels and pictures a second.
// A meeting server takes eight messages a second, so more pictures than that would only queue
// up behind each other; each one is encoded when the lane can send it straight away.
const PICTURE = {
  fast: { width: 960, fps: 8 },
  balanced: { width: 1280, fps: 8 },
  sharp: { width: 1600, fps: 4 },
  saver: { width: 960, fps: 4 },
};
const ENCODE_MS = 25; // about how long a picture takes from capture to the lane
const BEHIND_MS = 250; // the lane is this far behind: the next picture is skipped

// Which kinds of picture this device can show. The visitor says so when it introduces itself.
export async function laneCodecs() {
  const out = [];
  if (typeof VideoDecoder === 'function') {
    for (const c of CODECS) {
      if (!c.codec) continue;
      try {
        if ((await VideoDecoder.isConfigSupported({ codec: c.codec })).supported) out.push(c.name);
      } catch {}
    }
  }
  if (typeof createImageBitmap === 'function') out.push('jpeg');
  return out;
}

function fit(width, height, most) {
  const scale = Math.min(1, most / Math.max(1, width));
  const even = (n) => Math.max(2, Math.round((n * scale) / 2) * 2);
  return [even(width), even(height)];
}

// The desk's side: frames of the captured screen go in, encoded pictures go onto the lane.
export class ScreenSender {
  // codecs: what the visitor can show. force: self-test, use this kind only.
  constructor({ lane, track, codecs, quality, force }) {
    this.lane = lane;
    this.codecs = Array.isArray(codecs) ? codecs : [];
    this.force = force || '';
    this.profile = PICTURE[quality] || PICTURE.balanced;
    this.codec = null;
    this.encoder = null;
    this.size = '';
    this.bitrate = 0;
    this.configuredAt = 0;
    this.wantKey = true;
    this.lastAt = 0;
    this.first = null;
    this.busy = false;
    this.stopped = false;
    this.turn = 0;
    this.reader = null;
    this.canvas = null;
    this.sent = 0;
    this.offKey = lane.on('key', () => (this.wantKey = true));
    this.offRate = lane.on('rate', () => this._rate());
    this.track = track;
    this.eased = false; // the capture was asked for fewer frames, for this way
    // The capture is left alone until this way is open: a direct path that opens first finds
    // it exactly as it was, at its full frame rate and with nothing else reading it.
    this.offOpen = lane.opened ? null : lane.on('open', () => this.stopped || this._read());
    if (lane.opened) this._read();
  }

  // Another screen was chosen: the frames now come from this track.
  setTrack(track) {
    this.track = track;
    this.eased = false;
    if (this.lane.opened) this._read();
  }

  _read() {
    const track = this.track;
    const turn = ++this.turn;
    if (this.reader) this.reader.cancel().catch(() => {});
    this.wantKey = true;
    try {
      track.applyConstraints({ frameRate: { max: 30 } }).catch(() => {}); // more is never sent
      this.eased = true;
    } catch {}
    const reader = (this.reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader());
    (async () => {
      for (;;) {
        const { value: frame, done } = await reader.read().catch(() => ({ done: true }));
        if (done || this.stopped || turn !== this.turn) {
          if (frame) frame.close();
          return;
        }
        try {
          await this._frame(frame);
        } catch (err) {
          console.warn('a picture was not sent:', err && err.message);
        } finally {
          frame.close();
        }
      }
    })();
  }

  setQuality(name) {
    this.profile = PICTURE[name] || PICTURE.balanced;
  }

  stop() {
    this.stopped = true;
    this.offKey();
    this.offRate();
    if (this.offOpen) this.offOpen();
    if (this.reader) this.reader.cancel().catch(() => {});
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.encoder = this.reader = null;
  }

  _target() {
    return Math.round(this.lane.kbps * 800); // four fifths of the lane's rate, in bits a second
  }

  async _frame(frame) {
    const now = performance.now();
    if (now - this.lastAt < 1000 / this.profile.fps - 12) return;
    if (!this.lane.opened || this.lane.videoBacklogMs() > BEHIND_MS || this.lane.sendIn() > ENCODE_MS) return;
    if (!this.codec) await this._choose();
    const still = !this.codec.codec;
    const [w, h] = fit(frame.displayWidth, frame.displayHeight, still ? Math.min(960, this.profile.width) : this.profile.width);
    if (!this.canvas || this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas = new OffscreenCanvas(w, h);
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      this.ctx.imageSmoothingQuality = 'high';
    }
    if (this.first == null) this.first = frame.timestamp;
    const ts = Math.max(0, frame.timestamp - this.first);
    if (still) {
      if (this.busy) return;
      this.busy = true;
      this.lastAt = now;
      try {
        this.ctx.drawImage(frame, 0, 0, w, h);
        const blob = await this.canvas.convertToBlob({ type: 'image/jpeg', quality: 0.5 });
        const data = new Uint8Array(await blob.arrayBuffer());
        if (!this.stopped && this.lane.sendVideo(data, { key: true, codec: this.codec.id, ts: Math.round(ts / 1000) })) this.sent += 1;
      } finally {
        this.busy = false;
      }
      return;
    }
    if (!this.encoder || this.size !== w + 'x' + h) this._configure(w, h);
    if (this.encoder.encodeQueueSize > 1) return;
    this.lastAt = now;
    this.ctx.drawImage(frame, 0, 0, w, h);
    const small = new VideoFrame(this.canvas, { timestamp: ts });
    const key = this.wantKey;
    this.wantKey = false;
    try {
      this.encoder.encode(small, { keyFrame: key });
    } finally {
      small.close();
    }
  }

  async _choose() {
    for (const c of CODECS) {
      if (!this.codecs.includes(c.name) || (this.force && this.force !== c.name)) continue;
      if (!c.codec) break;
      if (typeof VideoEncoder !== 'function') continue;
      try {
        const answer = await VideoEncoder.isConfigSupported({ codec: c.codec, width: 1280, height: 720, bitrate: 500000, framerate: 10, latencyMode: 'realtime' });
        if (answer.supported) {
          this.codec = c;
          return;
        }
      } catch {}
    }
    this.codec = CODECS[CODECS.length - 1];
  }

  _config(w, h) {
    return { codec: this.codec.codec, width: w, height: h, bitrate: this.bitrate, framerate: this.profile.fps, latencyMode: 'realtime', contentHint: 'detail' };
  }

  _configure(w, h) {
    if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
    this.size = w + 'x' + h;
    this.dims = [w, h];
    this.bitrate = this._target();
    this.configuredAt = performance.now();
    const encoder = (this.encoder = new VideoEncoder({
      output: (chunk) => {
        if (this.stopped || this.encoder !== encoder) return;
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        if (this.lane.sendVideo(data, { key: chunk.type === 'key', codec: this.codec.id, ts: Math.round(chunk.timestamp / 1000) })) this.sent += 1;
        else this.wantKey = true;
      },
      error: (err) => {
        console.warn('the picture encoder stopped:', err && err.message);
        if (this.encoder === encoder) this.encoder = null;
      },
    }));
    encoder.configure(this._config(w, h));
    this.wantKey = true;
  }

  // The lane's rate moved: the encoder follows, but not for every small step.
  _rate() {
    if (!this.encoder || this.encoder.state !== 'configured' || !this.dims) return;
    const want = this._target();
    if (Math.abs(want - this.bitrate) < this.bitrate * 0.2 || performance.now() - this.configuredAt < 3000) return;
    this.bitrate = want;
    this.configuredAt = performance.now();
    try {
      this.encoder.configure(this._config(this.dims[0], this.dims[1]));
    } catch {
      this.encoder = null;
    }
  }
}

// The visitor's side: pictures from the lane are decoded and painted, and the video element
// shows what was painted, so everything that reads the video (size, pointer, full screen)
// works as it does on a direct connection.
export class ScreenReceiver {
  constructor({ lane, video }) {
    this.lane = lane;
    this.video = video;
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.canvas.height = 16;
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.stream = this.canvas.captureStream();
    this.decoder = null;
    this.codec = '';
    this.frames = 0;
    this.bytes = 0;
    this.waits = new Map();
    this.decodeMs = 0;
    this.closed = false;
    video.srcObject = this.stream;
    video.play().catch(() => {
      video.muted = true;
      video.play().catch(() => {});
    });
    this.off = lane.on('video', (v) => this._video(v));
  }

  close() {
    this.closed = true;
    this.off();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
    this.stream.getTracks().forEach((t) => t.stop());
  }

  _video({ data, key, codec, ts }) {
    if (this.closed) return;
    this.bytes += data.length;
    const c = CODECS.find((x) => x.id === codec);
    if (!c) return;
    if (!c.codec) {
      const began = performance.now();
      createImageBitmap(new Blob([data], { type: 'image/jpeg' })).then(
        (picture) => {
          this._paint(picture, picture.width, picture.height, began);
          picture.close();
        },
        () => {}
      );
      this.codec = c.name;
      return;
    }
    if (!this.decoder || this.codec !== c.name) {
      if (!key) return this.lane.askKey();
      this._open(c);
    }
    try {
      this.waits.set(ts * 1000, performance.now());
      if (this.waits.size > 60) this.waits.delete(this.waits.keys().next().value);
      this.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts * 1000, data }));
    } catch {
      this._broken();
    }
  }

  _open(c) {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.codec = c.name;
    const decoder = (this.decoder = new VideoDecoder({
      output: (frame) => {
        if (!this.closed && this.decoder === decoder) this._paint(frame, frame.displayWidth, frame.displayHeight, this.waits.get(frame.timestamp));
        this.waits.delete(frame.timestamp);
        frame.close();
      },
      error: () => this.decoder === decoder && this._broken(),
    }));
    decoder.configure({ codec: c.codec, optimizeForLatency: true });
  }

  // The decoder gave up: a new one starts at the next picture that needs no earlier one.
  _broken() {
    this.decoder = null;
    this.lane.askKey();
  }

  _paint(source, width, height, began) {
    if (this.closed) return;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.ctx.drawImage(source, 0, 0);
    this.frames += 1;
    if (began) this.decodeMs = this.decodeMs * 0.8 + (performance.now() - began) * 0.2;
  }
}
