/*
 * Moteur de comptage du zikr — reconnaissance de la « forme sonore » de la phrase.
 *
 *  1. FrontEnd : toutes les 32 ms, le niveau sonore dans 6 bandes de fréquences de la voix.
 *                Le bruit de fond (moteur, route) est suivi en continu et retiré.
 *  2. Trainer  : l'utilisateur dit sa phrase 3 fois -> on garde sa forme (le « modèle »).
 *  3. Matcher  : pendant le zikr, on suit en direct où on en est dans le modèle
 *                (alignement souple : plus vite, plus lentement, enchaîné ou avec pauses).
 *                Chaque passage complet du modèle = +1.
 *
 * Le même fichier tourne dans le navigateur et dans les tests (Node).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ZikrEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var NB = 6;                               // nombre de bandes
  var BANDS = [[250, 500], [500, 1000], [1000, 1800], [1800, 2800], [2800, 4200], [4200, 7000]]; // Hz
  var HOP = 32;                             // ms entre deux trames

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  var QUIET_F = 0.12;                       // en dessous, une trame ne « dit » rien (silence, souffle)
  function meanOf(f) { var m = 0; for (var i = 0; i < f.length; i++) m += f[i]; return m / f.length; }
  function filled(v) { var a = []; for (var i = 0; i < NB; i++) a.push(v); return a; }
  function median(a) {
    var s = Array.prototype.slice.call(a).sort(function (x, y) { return x - y; });
    var m = s.length >> 1;
    return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0;
  }
  function percentile(a, p) {
    var s = Array.prototype.slice.call(a).sort(function (x, y) { return x - y; });
    if (!s.length) return 0;
    return s[clamp(Math.round(p * (s.length - 1)), 0, s.length - 1)];
  }
  function sumDb(b) {
    var p = 0;
    for (var i = 0; i < b.length; i++) p += Math.pow(10, b[i] / 10);
    return 10 * Math.log10(p + 1e-12);
  }

  /* ---------- 1. FrontEnd : niveaux -> trames régulières + voix oui/non ---------- */
  var SUB = 20, NSUB = 16;                  // bruit de fond = minimum sur 16 x 640 ms (~10 s)
  var STEADY = 40;                          // 40 trames (~1,3 s) pour repérer un bruit stable
  var MINBURST = 7;                         // un son isolé de moins de 7 trames = un clic, pas de la voix
  function FrontEnd(opts) {
    opts = opts || {};
    this.margin = opts.margin != null ? opts.margin : 7;  // dB au-dessus du bruit pour « ça parle »
    this.hyst = 3;
    this.onMs = 40;
    this.hangMs = 150;
    this.noise = -70;                    // bruit de fond global (dB)
    this.bandNoise = filled(-70);
    this.range = filled(20);       // écart bruit -> voix forte, par bande (dB)
    this.level = -70;
    this.speech = false;
    this._above = 0; this._below = 0;
    this._t = 0; this._n = 0; this._sum = filled(0); this._last = filled(-70);
    this._bs = filled(-70);     // niveaux par bande lissés
    this._bl = filled(-70);     // niveaux par bande, moyenne lente
    this._slow = -70; this._long = -70;
    this._ring = []; this._cur = null; this._curN = 0;
    this._hist = [];
    this._pend = null; this._sil = 1e9;
  }
  FrontEnd.prototype._fill = function (lvl, bands) {
    this._ring = [];
    for (var i = 0; i < NSUB; i++) this._ring.push({ l: lvl, b: bands.slice() });
    this._cur = { l: lvl, b: bands.slice() }; this._curN = 0;
    this._hist = [];
  };
  // calibrage : quelques mesures de silence -> bruit de fond de départ
  FrontEnd.prototype.calibrate = function (samples) {
    if (!samples.length) return;
    var bn = [];
    for (var b = 0; b < NB; b++) bn.push(median(samples.map(function (s) { return s[b]; })));
    var lv = median(samples.map(sumDb));
    this.noise = lv; this.bandNoise = bn.slice();
    this.level = this._slow = this._long = lv;
    this._bs = bn.slice(); this._bl = bn.slice();
    this._fill(lv - 1.5, bn.map(function (v) { return v - 1.5; }));
  };
  // reçoit une mesure (4 niveaux en dB) et le temps écoulé ; rend 0, 1 ou plusieurs trames
  FrontEnd.prototype.push = function (bands, dt) {
    var out = [];
    for (var b = 0; b < NB; b++) this._sum[b] += isFinite(bands[b]) ? Math.max(bands[b], -120) : -120;
    this._n++;
    this._t += Math.min(dt, 500);
    while (this._t >= HOP) {
      this._t -= HOP;
      if (this._n > 0) {
        for (b = 0; b < NB; b++) { this._last[b] = this._sum[b] / this._n; this._sum[b] = 0; }
        this._n = 0;
      }
      this._debounce(this._frame(this._last), out);
    }
    return out;
  };
  // un son très court entouré de silence (clignotant, choc) n'est pas de la voix
  FrontEnd.prototype._debounce = function (fr, out) {
    if (this._pend) {
      if (fr.speech) {
        this._pend.push(fr);
        if (this._pend.length >= MINBURST) {
          for (var i = 0; i < this._pend.length; i++) out.push(this._pend[i]);
          this._pend = null; this._sil = 0;
        }
      } else {
        for (i = 0; i < this._pend.length; i++) {
          this._pend[i].speech = false; this._pend[i].masked = true; out.push(this._pend[i]);
        }
        this._sil += (this._pend.length + 1) * HOP;
        this._pend = null;
        out.push(fr);
      }
      return;
    }
    if (fr.speech && this._sil >= 200) { this._pend = [fr]; return; }
    this._sil = fr.speech ? 0 : this._sil + HOP;
    out.push(fr);
  };
  FrontEnd.prototype._frame = function (bands) {
    var dt = HOP, b, i;
    if (!this._cur) this._fill(sumDb(bands) - 1.5, bands.map(function (v) { return v - 1.5; }));
    var db = sumDb(bands);
    var k = db > this.level ? 1 - Math.exp(-dt / 15) : 1 - Math.exp(-dt / 60);
    this.level += k * (db - this.level);
    this._slow += (1 - Math.exp(-dt / 150)) * (db - this._slow);
    this._long += (1 - Math.exp(-dt / 500)) * (db - this._long);
    for (b = 0; b < NB; b++) {
      this._bs[b] += (1 - Math.exp(-dt / 60)) * (bands[b] - this._bs[b]);
      this._bl[b] += (1 - Math.exp(-dt / 500)) * (bands[b] - this._bl[b]);
    }
    // --- bruit de fond = niveau le plus bas des ~10 dernières secondes
    var cur = this._cur;
    if (this.level < cur.l) cur.l = this.level;
    for (b = 0; b < NB; b++) if (this._bs[b] < cur.b[b]) cur.b[b] = this._bs[b];
    if (++this._curN >= SUB) {
      this._ring.push(cur); if (this._ring.length > NSUB) this._ring.shift();
      this._cur = cur = { l: this.level, b: this._bs.slice() }; this._curN = 0;
    }
    // --- bruit qui monte d'un coup (on accélère, fenêtre ouverte) : un son stable n'est pas de la voix
    this._hist.push(this._slow); if (this._hist.length > STEADY) this._hist.shift();
    if (this._hist.length === STEADY) {
      var lo = Infinity, hi = -Infinity;
      for (i = 0; i < STEADY; i++) { if (this._hist[i] < lo) lo = this._hist[i]; if (this._hist[i] > hi) hi = this._hist[i]; }
      if (hi - lo < 6 && this._long > this.noise + 4) {
        var bl = this._bl;
        this._fill(this._long - 1.5, bl.map(function (v) { return v - 1.5; }));
        cur = this._cur;
      }
    }
    var mn = cur.l, bm = cur.b.slice();
    for (i = 0; i < this._ring.length; i++) {
      var r = this._ring[i];
      if (r.l < mn) mn = r.l;
      for (b = 0; b < NB; b++) if (r.b[b] < bm[b]) bm[b] = r.b[b];
    }
    this.noise = mn + 1.5;
    for (b = 0; b < NB; b++) this.bandNoise[b] = bm[b] + 1.5;
    // --- voix oui / non
    var on = this.noise + this.margin, off = on - this.hyst;
    if (!this.speech) {
      if (this.level > on) {
        this._above += dt;
        if (this._above >= this.onMs) { this.speech = true; this._below = 0; }
      } else this._above = 0;
    } else {
      if (this.level < off) {
        this._below += dt;
        if (this._below >= this.hangMs) { this.speech = false; this._above = 0; }
      } else this._below = 0;
    }
    // --- signal au-dessus du bruit, par bande, ramené entre 0 et 1
    var snr = new Array(NB), f = new Array(NB);
    for (b = 0; b < NB; b++) {
      snr[b] = Math.max(0, bands[b] - this.bandNoise[b]);
      if (this.speech) { // la « voix forte » de référence suit doucement la voix réelle
        if (snr[b] > this.range[b]) this.range[b] += 0.38; else this.range[b] -= 0.02;
        if (this.range[b] < 6) this.range[b] = 6;
      }
      f[b] = clamp(snr[b] / this.range[b], 0, 1);
    }
    return { speech: this.speech, masked: false, f: f, snr: snr, level: this.level, noise: this.noise };
  };

  /* ---------- 2. Trainer : apprendre la phrase ---------- */
  function Trainer(opts) {
    opts = opts || {};
    this.reps = opts.reps || 3;
    this.sepMs = opts.sepMs || 600;      // silence qui sépare deux répétitions
    this.minFrames = 8;                  // ~250 ms : en dessous c'est un bruit, pas une phrase
    this.utter = [];                     // répétitions terminées (listes de snr par trame)
    this._cur = [];
    this._sil = 0;
    this.done = false;
    this.result = null;
  }
  Trainer.prototype.feed = function (frame) {
    if (this.done) return true;
    if (frame.speech) {
      this._cur.push(frame.snr.slice());
      this._sil = 0;
    } else if (this._cur.length) {
      this._sil += HOP;
      if (this._sil >= this.sepMs) {
        if (this._cur.length >= this.minFrames) this.utter.push(this._cur);
        this._cur = [];
        this._sil = 0;
        if (this.utter.length >= this.reps) this._finish();
      }
    }
    return this.done;
  };
  Trainer.prototype._finish = function () {
    var lens = this.utter.map(function (u) { return u.length; });
    var med = median(lens);
    // la répétition de durée médiane sert de modèle
    var pick = 0, best = Infinity;
    for (var i = 0; i < lens.length; i++) if (Math.abs(lens[i] - med) < best) { best = Math.abs(lens[i] - med); pick = i; }
    var range = [];
    for (var b = 0; b < NB; b++) {
      var all = [];
      this.utter.forEach(function (u) { u.forEach(function (fr) { all.push(fr[b]); }); });
      range.push(Math.max(6, percentile(all, 0.95)));
    }
    var tpl = this.utter[pick].map(function (fr) {
      return fr.map(function (v, b) { return +clamp(v / range[b], 0, 1).toFixed(3); });
    });
    var spread = (Math.max.apply(null, lens) - Math.min.apply(null, lens)) / med;
    this.result = { template: tpl, range: range, ms: med * HOP, regular: spread <= 0.5 };
    this.done = true;
  };

  /* ---------- 3. Matcher : suivre le modèle et compter ---------- */
  function Matcher(template, opts) {
    opts = opts || {};
    this.T = template;
    this.L = template.length;
    this.credit = Math.max(1, Math.round(0.8 * this.L));    // +1 quand on a reconnu 80 % de la phrase
    this.near = Math.round(0.6 * this.L);                   // à une pause, 60 % suffit
    this.pauseMs = opts.pauseMs || 450;
    this.longPauseMs = opts.longPauseMs || 2500;
    this.count = opts.count || 0;
    this.lam = opts.lam != null ? opts.lam : 0.05;      // prix d'un écart au rythme courant
    this.alpha = opts.alpha != null ? opts.alpha : 0.02; // vitesse d'adaptation au rythme
    this.rho = 1;                                       // rythme courant (1 = comme à l'apprentissage)
    this._s2 = new Int16Array(this.L);
    this._pen = [];
    this._candN = -1; this._candC = 0;
    this.confirm = opts.confirm != null ? opts.confirm : 3;
    this.minV = Math.max(3, Math.round(0.25 * this.L));     // voix minimale pour valider une répétition
    this.cost = new Float64Array(this.L);
    this.wr = new Int32Array(this.L);
    this.vc = new Int32Array(this.L);
    this._c2 = new Float64Array(this.L);
    this._w2 = new Int32Array(this.L);
    this._v2 = new Int32Array(this.L);
    this._sil = 0; this._pauseDone = true; this._longDone = true;
    this.best = 0;
    this._reset();
  }
  var MAXSTEP = 5;                          // on peut avancer de 0 à 5 trames du modèle par trame entendue
  var ZERO = filled(0);
  Matcher.prototype._reset = function () {
    this.base = this.count;
    for (var j = 0; j < this.L; j++) { this.cost[j] = j === 0 ? 0 : 0.4 + 0.01 * j; this.wr[j] = 0; this.vc[j] = 0; }
    this.best = 0;
  };
  Matcher.prototype.feed = function (frame) {
    if (frame.speech) {
      this._sil = 0; this._pauseDone = false; this._longDone = false;
      this._step(frame.f, meanOf(frame.f) >= QUIET_F);
    } else {
      this._sil += HOP;
      // petit silence : la phrase continue peut-être, on suit toujours le modèle
      if (!this._pauseDone && this._sil < this.pauseMs) this._step(frame.masked ? ZERO : frame.f, false);
      if (!this._pauseDone && this._sil >= this.pauseMs) { this._pauseDone = true; this._pause(); }
      if (!this._longDone && this._sil >= this.longPauseMs) { this._longDone = true; this._commit(); }
    }
    return this.count;
  };
  // voiced = la trame contient vraiment de la voix (il en faut assez pour valider une répétition)
  Matcher.prototype._step = function (f, voiced) {
    var L = this.L, T = this.T, cost = this.cost, wr = this.wr, vc = this.vc;
    var c2 = this._c2, w2 = this._w2, s2 = this._s2, v2 = this._v2;
    var rho = this.rho, lam = this.lam, minV = this.minV, add = voiced ? 1 : 0;
    var maxS = Math.min(L - 1, MAXSTEP);
    var pen = this._pen; pen.length = 0;
    for (var q = 0; q <= maxS; q++) pen.push(lam * Math.abs(q - rho) + (q === 0 ? 0.02 : 0));
    var min = Infinity, arg = 0;
    for (var j = 0; j < L; j++) {
      var t = T[j], d = 0;
      for (var b = 0; b < NB; b++) d += Math.abs(f[b] - t[b]);
      d /= NB;
      var bc = Infinity, bk = j, bs = 0;
      for (var s = 0; s <= maxS; s++) {
        var k = j - s; if (k < 0) k += L;
        var c = cost[k] + pen[s];
        if (c < bc) { bc = c; bk = k; bs = s; }
      }
      var v = vc[bk] + add, w = wr[bk];
      // a-t-on franchi le point « 80 % » en allant de bk à j, avec assez de voix entendue ?
      if (bs > 0 && ((this.credit - bk - 1 + L) % L) < bs && v >= minV) { w++; v = 0; }
      c2[j] = bc + d; w2[j] = w; s2[j] = bs; v2[j] = v;
      if (c2[j] < min) { min = c2[j]; arg = j; }
    }
    for (j = 0; j < L; j++) { cost[j] = c2[j] - min; wr[j] = w2[j]; vc[j] = v2[j]; }
    this.best = arg;
    if (voiced) this.rho = clamp(rho + this.alpha * (s2[arg] - rho), 0.6, 2.4);
    // le compte ne monte que si la même valeur tient plusieurs trames de suite
    var n = this.base + wr[arg];
    if (n > this.count) {
      if (n === this._candN) this._candC++; else { this._candN = n; this._candC = 1; }
      if (this._candC >= this.confirm) this.count = n;
    } else this._candC = 0;
  };
  // vraie pause : la prochaine parole peut reprendre où on en était, ou repartir du début
  Matcher.prototype._pause = function () {
    var L = this.L, bc = Infinity, bw = 0;
    for (var j = 0; j < L; j++) {
      var endish = j >= this.near || j < 0.25 * L;
      var c = this.cost[j] + (endish ? 0.1 : 0.6);
      if (c < bc) { bc = c; bw = this.wr[j] + (this._almost(j) ? 1 : 0); }
    }
    if (bc < this.cost[0]) { this.cost[0] = bc; this.wr[0] = bw; this.vc[0] = 0; }
    this._show();
  };
  // presque au bout de la phrase (60 à 80 %) avec assez de voix : à une pause, ça compte
  Matcher.prototype._almost = function (j) {
    return j >= this.near && j < this.credit && this.vc[j] >= this.minV;
  };
  // longue pause : on solde et on repart proprement
  Matcher.prototype._commit = function () {
    var j = this.best;
    var n = this.base + this.wr[j] + (this._almost(j) ? 1 : 0);
    if (n > this.count) this.count = n;
    this._reset();
  };
  Matcher.prototype._show = function () {
    var min = Infinity, arg = 0;
    for (var j = 0; j < this.L; j++) if (this.cost[j] < min) { min = this.cost[j]; arg = j; }
    this.best = arg;
    var n = this.base + this.wr[arg];
    if (n > this.count) this.count = n;
  };
  // mise en pause par l'utilisateur : on solde ce qui est en cours
  Matcher.prototype.flush = function () {
    this._commit();
    this._sil = 0; this._pauseDone = true; this._longDone = true;
  };
  // correction manuelle (+1 / −1)
  Matcher.prototype.adjust = function (delta) {
    if (this.count + delta < 0) return;
    this.count += delta;
    this.base += delta;
  };
  // où en est-on dans la phrase (0..1), pour l'affichage
  Matcher.prototype.progress = function () { return this.best / this.L; };

  return {
    NB: NB, BANDS: BANDS, HOP: HOP,
    FrontEnd: FrontEnd, Trainer: Trainer, Matcher: Matcher,
    median: median, sumDb: sumDb,
  };
});
