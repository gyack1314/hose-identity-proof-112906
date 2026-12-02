import {
  coveredLength,
  finite,
  intersectIntervals,
  mergeIntervals,
  mountNumber,
  object,
  span as normaliseSpan,
  text,
  uniqueStrings,
} from './validate.mjs';
import { ValidationError, fail, problem } from './errors.mjs';

const READING_DEFAULTS = { steady: false };

function clone(value) {
  return structuredClone(value);
}

function collectProblems(list) {
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const key = item.code + ':' + (item.end ?? '') + ':' + (item.mount ?? '');
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function hard(problems) {
  return problems.filter(item => item.severity === 'hard');
}

function soft(problems) {
  return problems.filter(item => item.severity === 'soft');
}

export class DeviceService {
  #clock = 0;
  #seq = 0;
  #claimSeq = 0;

  constructor(source = null) {
    this.hoses = new Map();
    this.benches = new Map();
    this.requests = new Map();
    this.sessions = new Map();
    this.endpoints = new Map();
    this.mounts = new Map();
    this.readings = [];
    this.pendingMessages = [];
    this.claims = [];
    this.claimsById = new Map();
    this.history = [];
    this.observedSnapshots = [];
    this.expectedTopology = new Map();
    this.findings = [];
    if (source) this.load(source);
  }

  // ---------------------------------------------------------------- loading

  load(source) {
    object(source, 'case');
    if (source.hoses !== undefined) {
      object(source.hoses, 'case.hoses');
      for (const [id, spec] of Object.entries(source.hoses)) {
        this.addHose({ id, ...object(spec, `hoses.${id}`) });
      }
    }
    if (source.benches !== undefined) {
      object(source.benches, 'case.benches');
      for (const [id, spec] of Object.entries(source.benches)) {
        this.addBench({ id, ...object(spec, `benches.${id}`) });
      }
    }
    if (source.requests !== undefined) {
      object(source.requests, 'case.requests');
      for (const [id, spec] of Object.entries(source.requests)) {
        this.requestTest({ id, ...object(spec, `requests.${id}`) });
      }
    }
    if (source.topology !== undefined) {
      object(source.topology, 'case.topology');
      for (const [name, mapping] of Object.entries(source.topology)) {
        object(mapping, `topology.${name}`);
        this.expectedTopology.set(name, clone(mapping));
      }
      const initial = source.topology.before;
      if (initial) {
        for (const [end, serial] of Object.entries(initial)) {
          text(end, 'topology.before 的端位');
          text(serial, `topology.before.${end} 的软管序号`);
          this.ensureEndpoint(end);
          this.endpoints.get(end).serial = serial;
          this.endpoints.get(end).identity = 'registered';
          this.endpoints.get(end).attached = true;
          this.endpoints.get(end).mount = 1;
          this.endpoints.get(end).series = 1;
          this.endpoints.get(end).since = 0;
          this.mounts.set(this.mountKey(end, 1), {
            end,
            mount: 1,
            serial,
            identity: 'registered',
            attached: true,
            openedAt: 0,
            closedAt: null,
            reportedSerial: serial,
            labelRead: null,
          });
          this.recordMount(end, 1, this.mounts.get(this.mountKey(end, 1)));
        }
      }
    }
    if (source.messages !== undefined) {
      if (!Array.isArray(source.messages)) fail('case.messages 应为数组');
      for (const message of source.messages) this.pendingMessages.push(object(message, 'message'));
    }
    this.observeTopology();
    return this;
  }

  mountKey(end, mount) {
    return `${end}#${mount}`;
  }

  recordMount(end, mount, record) {
    this.mounts.set(this.mountKey(end, mount), record);
    return record;
  }

  // ------------------------------------------------------------- catalogue

  addHose({ id, label, note } = {}) {
    text(id, '软管序号');
    if (this.hoses.has(id)) fail(`软管序号 ${id} 已登记，序号不复用`);
    text(label ?? '未标', `软管 ${id} 的接头标签`);
    const hose = { id, label: label ?? '未标', note: note ?? null };
    this.hoses.set(id, hose);
    this.pushHistory('addHose', { id, label: hose.label });
    return clone(hose);
  }

  addBench({ id, name, note } = {}) {
    text(id, '台架标识');
    if (this.benches.has(id)) fail(`台架 ${id} 已登记`);
    const bench = { id, name: name ?? id, note: note ?? null };
    this.benches.set(id, bench);
    this.pushHistory('addBench', { id });
    return clone(bench);
  }

  requestTest({ id, ends, duration, bench, note } = {}) {
    text(id, '试验申请标识');
    if (this.requests.has(id)) fail(`试验申请 ${id} 已登记`);
    const endList = uniqueStrings(ends, `试验申请 ${id} 的 ends`);
    const time = finite(duration, `试验申请 ${id} 的 duration`);
    if (!(time > 0)) fail(`试验申请 ${id} 的 duration 应为正数`);
    if (bench !== undefined) {
      text(bench, `试验申请 ${id} 的 bench`);
      if (!this.benches.has(bench)) fail(`试验申请 ${id} 引用了未登记的台架 ${bench}`);
    }
    const request = { id, ends: endList, duration: time, bench: bench ?? null, note: note ?? null };
    this.requests.set(id, request);
    this.pushHistory('requestTest', { id, ends: endList, duration: time, bench: request.bench });
    return clone(request);
  }

  // ---------------------------------------------------------------- lifecycle

  startSession(id, options = {}) {
    text(id, '设备时段标识');
    if (this.sessions.has(id)) fail(`设备时段 ${id} 已存在`);
    const spec = object(options ?? {}, `设备时段 ${id} 的选项`);
    const window = spec.window === undefined ? null : normaliseSpan(spec.window, `设备时段 ${id} 的 window`);
    if (spec.window !== undefined) {
      if (window[0] < 0) fail(`设备时段 ${id} 的 window 不能早于 0`);
    }
    const device = spec.device === undefined ? null : text(spec.device, `设备时段 ${id} 的 device`);
    const bench = spec.bench === undefined ? null : text(spec.bench, `设备时段 ${id} 的 bench`);
    if (bench !== null && !this.benches.has(bench)) fail(`设备时段 ${id} 引用了未登记的台架 ${bench}`);
    const session = {
      id,
      window,
      device,
      bench,
      packs: new Map(),
      readings: [],
      claims: [],
      startedAt: this.#clock,
      note: spec.note ?? null,
      status: 'open',
    };
    this.sessions.set(id, session);
    this.pushHistory('test', { session: id, window, device, bench });
    if (spec.packs !== undefined) {
      const packs = Array.isArray(spec.packs) ? spec.packs : [spec.packs];
      for (const pack of packs) this.installPack(id, pack);
    }
    this.ingestPending(id);
    return this.sessionReport(id);
  }

  installPack(sessionId, pack) {
    const session = this.getSession(sessionId);
    object(pack, '补包');
    const id = text(pack.id, '补包标识');
    if (session.packs.has(id)) fail(`设备时段 ${sessionId} 已装入补包 ${id}`);
    const generation = mountNumber(pack.generation, '补包代次');
    const record = { id, generation, installedAt: this.#clock };
    session.packs.set(id, record);
    for (const reading of session.readings) {
      if (reading.pack === id && reading.packUnregistered) {
        reading.packUnregistered = false;
        reading.packInstalledLater = true;
      }
    }
    const generations = new Set([...session.packs.values()].map(item => item.generation));
    if (generations.size > 1) {
      this.addFinding(problem('PACK_MIX', '同一设备时段装入了不同代次的补包，证据不得混用', {
        session: sessionId,
        mount: Math.max(...generations),
        generations: [...generations].sort((a, b) => a - b),
      }));
    }
    this.pushHistory('installPack', { session: sessionId, pack: id, generation });
    this.reevaluateClaims();
    return clone(record);
  }

  ingestPending(sessionId) {
    const remaining = [];
    for (const message of this.pendingMessages) {
      if (message.session === sessionId) this.readPressure(message);
      else remaining.push(message);
    }
    this.pendingMessages = remaining;
  }

  flushPending() {
    const remaining = [];
    for (const message of this.pendingMessages) {
      if (this.sessions.has(message.session)) this.readPressure(message);
      else remaining.push({ ...message, deferred: 'SESSION_UNKNOWN' });
    }
    this.pendingMessages = remaining;
    return remaining.length;
  }

  // ----------------------------------------------------- endpoint feedback

  ensureEndpoint(end, bench = null) {
    if (this.endpoints.has(end)) return this.endpoints.get(end);
    const endpoint = {
      end,
      bench,
      attached: false,
      mount: null,
      series: 0,
      serial: null,
      identity: null,
      since: null,
      closedMount: null,
      sensor: null,
      labelConflict: null,
      relation: null,
    };
    this.endpoints.set(end, endpoint);
    return endpoint;
  }

  requireEndpoint(end) {
    const endpoint = this.endpoints.get(end);
    if (!endpoint) fail(`端位 ${end} 没有登记在当前连接关系中`);
    return endpoint;
  }

  assertKnownSerial(serial) {
    text(serial, '软管序号');
    if (!this.hoses.has(serial)) fail(`软管序号 ${serial} 未登记`);
    return this.hoses.get(serial);
  }

  closeCurrentMount(endpoint, reason) {
    if (endpoint.mount === null) return;
    const record = this.mounts.get(this.mountKey(endpoint.end, endpoint.mount));
    if (record && record.attached) {
      record.attached = false;
      record.closedAt = this.#clock;
      record.closeReason = reason ?? 'detach';
    }
    endpoint.closedMount = endpoint.mount;
    endpoint.attached = false;
  }

  beginMount(endpoint, { serial, mount, identity, reportedSerial, labelRead, readLabel, session, sensor }) {
    const previous = endpoint.series ?? 0;
    const nextMount = mount === undefined ? previous + 1 : mountNumber(mount);
    if (nextMount <= previous) {
      fail(`端位 ${endpoint.end} 的新安装代次 ${nextMount} 必须大于 ${previous}`);
    }
    if (this.mounts.has(this.mountKey(endpoint.end, nextMount))) {
      fail(`端位 ${endpoint.end} 的安装代次 ${nextMount} 已使用，代次不能复用`);
    }
    endpoint.mount = nextMount;
    endpoint.series = nextMount;
    endpoint.attached = true;
    endpoint.since = this.#clock;
    endpoint.labelConflict = null;
    if (sensor !== undefined) endpoint.sensor = sensor === null ? null : text(sensor, '传感器归属');
    if (serial === undefined || serial === null) {
      endpoint.serial = null;
      endpoint.identity = 'unconfirmed';
    } else {
      this.assertKnownSerial(serial);
      endpoint.serial = serial;
      endpoint.identity = identity ?? 'reported';
    }
    if (reportedSerial !== undefined && reportedSerial !== null) {
      this.assertKnownSerial(reportedSerial);
      if (endpoint.serial !== null && endpoint.serial !== reportedSerial) {
        endpoint.labelConflict = problem('HOSE_MISMATCH', `接管反馈为 ${reportedSerial}，实际读标为 ${endpoint.serial}`, {
          end: endpoint.end,
          mount: nextMount,
        });
        endpoint.serial = reportedSerial;
        endpoint.identity = 'read';
      }
    }
    if (readLabel !== undefined && readLabel !== null) {
      this.applyLabelRead(endpoint, nextMount, readLabel);
    }
    const record = {
      end: endpoint.end,
      mount: nextMount,
      serial: endpoint.serial,
      identity: endpoint.identity,
      attached: true,
      openedAt: this.#clock,
      closedAt: null,
      reportedSerial: reportedSerial ?? serial ?? null,
      labelRead: readLabel ?? null,
      session: session ?? null,
      bench: endpoint.bench,
    };
    this.recordMount(endpoint.end, nextMount, record);
    this.pushHistory('mount', {
      end: endpoint.end,
      mount: nextMount,
      serial: endpoint.serial,
      identity: endpoint.identity,
      bench: endpoint.bench,
      session: session ?? null,
    });
    this.observeTopology();
    this.reevaluateClaims();
    return record;
  }

  applyLabelRead(endpoint, mount, label) {
    text(label, '接头读标');
    const candidates = [...this.hoses.values()].filter(hose => hose.label === label);
    const record = this.mounts.get(this.mountKey(endpoint.end, mount));
    if (record) record.labelRead = label;
    if (!candidates.length) {
      endpoint.labelConflict = problem('LABEL_CONFLICT', `接头读标 ${label} 不对应任何已登记软管`, {
        end: endpoint.end,
        mount,
        label,
      });
      endpoint.identity = 'unconfirmed';
      return { status: 'unknown', label };
    }
    if (candidates.length > 1) {
      endpoint.labelConflict = problem('LABEL_AMBIGUOUS', `接头读标 ${label} 对应 ${candidates.length} 条软管，无法确定序号`, {
        end: endpoint.end,
        mount,
        label,
        candidates: candidates.map(hose => hose.id).sort(),
      });
      endpoint.identity = 'unconfirmed';
      return { status: 'ambiguous', label, candidates: candidates.map(hose => hose.id).sort() };
    }
    const [hose] = candidates;
    if (endpoint.serial !== null && endpoint.serial !== hose.id) {
      endpoint.labelConflict = problem('LABEL_CONFLICT', `读标 ${label} 属于 ${hose.id}，不是登记的 ${endpoint.serial}`, {
        end: endpoint.end,
        mount,
        label,
        expected: endpoint.serial,
        read: hose.id,
      });
      endpoint.identity = 'unconfirmed';
      return { status: 'conflict', label, serial: hose.id };
    }
    endpoint.serial = hose.id;
    endpoint.identity = 'read';
    const stored = this.mounts.get(this.mountKey(endpoint.end, mount));
    if (stored) {
      stored.serial = hose.id;
      stored.identity = 'read';
    }
    return { status: 'confirmed', label, serial: hose.id };
  }

  attach(feedback = {}) {
    object(feedback, '接管反馈');
    const end = text(feedback.end, '接管反馈的端位');
    const endpoint = this.ensureEndpoint(end, feedback.bench ?? null);
    if (feedback.bench !== undefined && feedback.bench !== null) {
      text(feedback.bench, '接管反馈的台架');
      if (!this.benches.has(feedback.bench)) fail(`台架 ${feedback.bench} 未登记`);
      endpoint.bench = feedback.bench;
    }
    if (endpoint.attached && feedback.replace !== true) {
      fail(`端位 ${end} 仍连接着，应先拆下再接管，或明确 replace`);
    }
    if (endpoint.attached && feedback.replace === true) this.closeCurrentMount(endpoint, 'replace');
    this.#clock += 1;
    const hose = feedback.hose ?? feedback.serial ?? null;
    const serial = hose === null ? null : text(hose, '接管反馈的软管序号');
    const readSerial = feedback.readSerial ?? feedback.actualSerial ?? null;
    const record = this.beginMount(endpoint, {
      serial,
      mount: feedback.mount,
      identity: feedback.identity ?? (readSerial === null ? 'reported' : 'read'),
      reportedSerial: readSerial,
      labelRead: feedback.readLabel,
      session: feedback.session,
      sensor: feedback.sensor,
    });
    return clone(record);
  }

  detach(end, options = {}) {
    const endpoint = this.requireEndpoint(end);
    if (!endpoint.attached) fail(`端位 ${end} 当前没有连接`);
    this.#clock += 1;
    const mount = endpoint.mount;
    this.closeCurrentMount(endpoint, 'detach');
    this.pushHistory('detach', { end, mount, reason: options.reason ?? null });
    this.observeTopology();
    this.reevaluateClaims();
    return { end, mount, attached: false };
  }

  reconnect(end, options = {}) {
    const endpoint = this.ensureEndpoint(end, options.bench ?? null);
    if (endpoint.attached) this.closeCurrentMount(endpoint, 'reconnect');
    this.#clock += 1;
    const record = this.beginMount(endpoint, {
      serial: options.hose ?? options.serial ?? null,
      mount: options.mount,
      identity: options.identity ?? (options.hose ?? options.serial ? 'reported' : 'unconfirmed'),
      reportedSerial: options.readSerial ?? null,
      labelRead: options.readLabel,
      session: options.session,
      sensor: options.sensor,
    });
    this.pushHistory('reconnect', { end, mount: record.mount, serial: record.serial });
    return clone(record);
  }

  // A hose that was unplugged and hung back on the same end. The service must
  // decide between "same hose, same still-valid proof" and a real replacement.
  rehang(end, options = {}) {
    const endpoint = this.requireEndpoint(end);
    if (endpoint.attached) fail(`端位 ${end} 仍连接着，不能按挂回处理`);
    const closedMount = endpoint.closedMount;
    const previous = closedMount === null ? null : this.mounts.get(this.mountKey(end, closedMount));
    if (closedMount === null || !previous) fail(`端位 ${end} 没有已结束的安装代次，不能挂回原位`);
    this.#clock += 1;
    let observed = null;
    let observedBy = null;
    if (options.readSerial !== undefined && options.readSerial !== null) {
      this.assertKnownSerial(options.readSerial);
      observed = options.readSerial;
      observedBy = 'readSerial';
    } else if (options.readLabel !== undefined && options.readLabel !== null) {
      const label = text(options.readLabel, '挂回时的接头读标');
      const candidates = [...this.hoses.values()].filter(hose => hose.label === label);
      if (candidates.length === 1) {
        observed = candidates[0].id;
        observedBy = 'readLabel';
      } else {
        const result = {
          end,
          verdict: candidates.length ? 'label-ambiguous' : 'label-unknown',
          sameHose: false,
          proof: 'not-preserved',
          closedMount,
          mount: null,
          serial: null,
          observedLabel: label,
          observedBy: 'readLabel',
          candidates: candidates.map(hose => hose.id).sort(),
        };
        this.openReplacement(endpoint, null, options, 'rehang-unconfirmed');
        result.mount = endpoint.mount;
        this.pushHistory('rehang', { end, closedMount, ...result });
        this.observeTopology();
        this.reevaluateClaims();
        return result;
      }
    }
    if (observed === null) {
      const record = this.beginMount(endpoint, {
        serial: null,
        mount: options.mount,
        identity: 'unconfirmed',
        session: options.session,
        sensor: options.sensor,
      });
      const result = {
        end,
        verdict: 'unconfirmed',
        sameHose: false,
        proof: 'not-preserved',
        closedMount,
        mount: record.mount,
        serial: null,
        observedBy: null,
      };
      this.pushHistory('rehang', { end, closedMount, mount: record.mount, verdict: 'unconfirmed' });
      this.observeTopology();
      this.reevaluateClaims();
      return result;
    }
    const sameHose = previous.serial !== null && previous.serial === observed;
    if (!sameHose) {
      const record = this.openReplacement(endpoint, observed, options, 'rehang-replaced');
      const result = {
        end,
        verdict: 'replaced',
        sameHose: false,
        proof: 'not-preserved',
        closedMount,
        previousSerial: previous.serial,
        mount: record.mount,
        serial: observed,
        observedBy,
      };
      this.pushHistory('rehang', { end, closedMount, mount: record.mount, verdict: 'replaced', serial: observed });
      this.observeTopology();
      this.reevaluateClaims();
      return result;
    }
    // Same serial confirmed by an actual read: reopen the closed mount so the
    // evidence from before the unplugging is not treated as a swap.
    endpoint.attached = true;
    endpoint.mount = closedMount;
    endpoint.serial = observed;
    endpoint.identity = 'read';
    endpoint.since = this.#clock;
    endpoint.labelConflict = null;
    if (options.sensor !== undefined) {
      endpoint.sensor = options.sensor === null ? null : text(options.sensor, '传感器归属');
    }
    previous.attached = true;
    previous.closedAt = null;
    previous.reopenedAt = this.#clock;
    previous.closeReason = null;
    previous.identity = 'read';
    const result = {
      end,
      verdict: 'same-hose',
      sameHose: true,
      proof: 'preserved',
      closedMount,
      mount: closedMount,
      serial: observed,
      observedBy,
    };
    this.pushHistory('rehang', {
      end,
      closedMount,
      mount: closedMount,
      verdict: 'same-hose',
      serial: observed,
      observedBy,
    });
    this.observeTopology();
    this.reevaluateClaims();
    return result;
  }

  openReplacement(endpoint, serial, options, reason) {
    return this.beginMount(endpoint, {
      serial,
      mount: options.mount,
      identity: serial === null ? 'unconfirmed' : 'read',
      session: options.session,
      sensor: options.sensor,
    });
  }

  move(end, serial, mount, options = {}) {
    const endpoint = this.ensureEndpoint(end, options.bench ?? null);
    this.assertKnownSerial(serial);
    if (endpoint.attached) this.closeCurrentMount(endpoint, 'move');
    this.#clock += 1;
    const record = this.beginMount(endpoint, {
      serial,
      mount,
      identity: options.identity ?? 'reported',
      reportedSerial: options.readSerial ?? null,
      labelRead: options.readLabel,
      session: options.session,
      sensor: options.sensor,
    });
    this.pushHistory('move', { end, mount: record.mount, serial });
    return clone(record);
  }

  readSerial(end, serial, mount, options = {}) {
    const endpoint = this.requireEndpoint(end);
    this.assertKnownSerial(serial);
    const mountIndex = mount === undefined || mount === null ? endpoint.mount : mountNumber(mount);
    if (mountIndex === null) fail(`端位 ${end} 当前没有安装代次`);
    const record = this.mounts.get(this.mountKey(end, mountIndex));
    if (!record) fail(`端位 ${end} 的安装代次 ${mountIndex} 不存在`);
    this.#clock += 1;
    const previous = record.serial;
    record.serial = serial;
    record.identity = 'read';
    record.readAt = this.#clock;
    if (options.label !== undefined) record.labelRead = options.label;
    let conflict = null;
    if (mountIndex === endpoint.mount) {
      if (previous !== null && previous !== serial) {
        conflict = problem('HOSE_MISMATCH', `安装代次 ${mountIndex} 原先登记为 ${previous}，实际读标为 ${serial}`, {
          end,
          mount: mountIndex,
          previous,
          read: serial,
        });
        endpoint.labelConflict = conflict;
        this.addFinding(conflict);
      } else {
        endpoint.labelConflict = null;
      }
      endpoint.serial = serial;
      endpoint.identity = 'read';
      if (options.label !== undefined) this.applyLabelRead(endpoint, mountIndex, options.label);
    }
    this.pushHistory('readSerial', { end, mount: mountIndex, serial, previous, conflict: conflict?.code ?? null });
    this.observeTopology();
    this.reevaluateClaims();
    return {
      end,
      mount: mountIndex,
      serial,
      previous,
      identity: record.identity,
      conflict: conflict ? { ...conflict } : null,
    };
  }

  readLabel(end, label, mount) {
    const endpoint = this.requireEndpoint(end);
    const mountIndex = mount === undefined || mount === null ? endpoint.mount : mountNumber(mount);
    if (mountIndex === null) fail(`端位 ${end} 当前没有安装代次`);
    const record = this.mounts.get(this.mountKey(end, mountIndex));
    if (!record) fail(`端位 ${end} 的安装代次 ${mountIndex} 不存在`);
    this.#clock += 1;
    const result = this.applyLabelRead(endpoint, mountIndex, label);
    this.pushHistory('readLabel', { end, mount: mountIndex, label, ...result });
    this.observeTopology();
    this.reevaluateClaims();
    return result;
  }

  setSensor(end, sensor) {
    const endpoint = this.requireEndpoint(end);
    endpoint.sensor = sensor === null ? null : text(sensor, '传感器归属');
    this.pushHistory('setSensor', { end, sensor: endpoint.sensor });
    return { end, sensor: endpoint.sensor };
  }

  // ------------------------------------------------------------- readings

  readPressure(message = {}) {
    object(message, '压力读数');
    const sessionId = text(message.session, '压力读数的 session');
    const session = this.sessions.get(sessionId);
    if (!session) fail(`设备时段 ${sessionId} 不存在，不能接收读数`);
    const end = text(message.end, '压力读数的端位');
    const endpoint = this.requireEndpoint(end);
    const mount = mountNumber(message.mount ?? message.probeStamp, '压力读数的安装代次');
    const span = normaliseSpan(message.span, '压力读数 span');
    const steady = message.steady ?? READING_DEFAULTS.steady;
    if (typeof steady !== 'boolean') fail('压力读数的 steady 应为布尔值');
    const device = message.device === undefined ? null : text(message.device, '压力读数的设备');
    const sensor = message.sensor === undefined ? null : text(message.sensor, '压力读数的传感器');
    const pack = message.pack === undefined || message.pack === null ? null : text(message.pack, '压力读数的补包');
    const mountRecord = this.mounts.get(this.mountKey(end, mount));
    const reading = {
      id: `reading-${this.readings.length + 1}`,
      end,
      session: sessionId,
      mount,
      span,
      steady,
      device,
      sensor,
      pack,
      unknownMount: !mountRecord,
      staleMount: Boolean(mountRecord && mountRecord.attached === false),
      receivedAt: this.#clock,
      seq: this.#seq++,
    };
    this.readings.push(reading);
    session.readings.push(reading);
    if (reading.unknownMount) {
      this.addFinding(problem('UNCONFIRMED_MOUNT', `读数 ${reading.id} 的安装代次 ${mount} 没有接管反馈`, {
        session: sessionId,
        end,
        mount,
      }));
    }
    if (reading.staleMount) {
      reading.staleEvidence = true;
      this.addFinding(problem('HOLD_INTERRUPTED', `读数 ${reading.id} 到达时安装代次 ${mount} 已结束，旧保持不能跨过中断`, {
        session: sessionId,
        end,
        mount,
      }));
    }
    if (session.window) {
      const [start, finish] = session.window;
      if (span[0] < start || span[1] > finish) {
        reading.outsideWindow = true;
      }
    }
    if (device !== null && session.device !== null && device !== session.device) {
      reading.deviceMismatch = true;
    }
    if (sensor !== null && endpoint.sensor !== null && sensor !== endpoint.sensor) {
      reading.sensorMismatch = true;
    }
    if (pack !== null && !session.packs.has(pack)) {
      reading.packUnregistered = true;
    }
    this.pushHistory('reading', {
      end,
      session: sessionId,
      mount,
      span,
      steady,
      pack,
      device,
      reading: reading.id,
    });
    const flagged = this.readingMismatch(reading, end, sessionId);
    if (flagged) {
      reading.flagged = flagged.code;
      this.addFinding({ ...flagged, receivedAt: reading.receivedAt });
    }
    this.reevaluateClaims();
    return clone(reading);
  }

  // ---------------------------------------------------------------- claims

  claim(requestId, sessionId, options = {}) {
    const request = this.requests.get(requestId);
    if (!request) fail(`试验申请 ${requestId} 不存在`);
    const session = this.getSession(sessionId);
    const spec = object(options ?? {}, '领取试验的选项');
    const ends = spec.ends === undefined ? request.ends : uniqueStrings(spec.ends, '领取试验的 ends');
    for (const end of ends) {
      if (!request.ends.includes(end)) {
        fail(`试验申请 ${requestId} 不包含端位 ${end}`);
      }
    }
    this.#claimSeq += 1;
    const claim = {
      id: `claim-${this.#claimSeq}`,
      requestId,
      session: sessionId,
      ends,
      bench: spec.bench ?? session.bench ?? request.bench ?? null,
      note: spec.note ?? null,
      status: 'pending',
      createdAt: this.#clock,
      createdAtSeq: this.#seq++,
      evaluations: [],
      authorizations: [],
      conflictedAt: null,
      lastEvaluation: null,
    };
    this.claims.push(claim);
    this.claimsById.set(claim.id, claim);
    session.claims.push(claim.id);
    this.pushHistory('claim', {
      claim: claim.id,
      request: requestId,
      session: sessionId,
      ends,
      bench: claim.bench,
    });
    this.evaluateClaim(claim, { initial: true });
    return this.claimReport(claim.id);
  }

  getSession(id) {
    const session = this.sessions.get(id);
    if (!session) fail(`设备时段 ${id} 不存在`);
    return session;
  }

  getClaim(id) {
    const claim = this.claimsById.get(id);
    if (!claim) fail(`领取记录 ${id} 不存在`);
    return claim;
  }

  latestReadings(end, sessionId) {
    return this.readings.filter(reading => reading.end === end && reading.session === sessionId);
  }

  readingMismatch(reading, end, sessionId) {
    const session = this.sessions.get(sessionId);
    const endpoint = this.endpoints.get(end);
    if (session?.window) {
      const [start, finish] = session.window;
      if (reading.span[0] < start || reading.span[1] > finish) {
        return problem('SESSION_WINDOW', `读数 ${reading.id} 落在设备时段窗口之外`, {
          session: sessionId,
          reading: reading.id,
          span: [...reading.span],
          window: [...session.window],
        });
      }
    }
    if (reading.device !== null && session?.device !== null && reading.device !== session?.device) {
      return problem('DEVICE_MISMATCH', `读数 ${reading.id} 的设备 ${reading.device} 与设备时段 ${sessionId} 的 ${session.device} 不一致`, {
        session: sessionId,
        reading: reading.id,
        device: reading.device,
        expected: session?.device,
      });
    }
    if (reading.sensor !== null && endpoint?.sensor !== null && reading.sensor !== endpoint?.sensor) {
      return problem('SENSOR_MISMATCH', `读数 ${reading.id} 的传感器 ${reading.sensor} 不属于端位 ${end} 的 ${endpoint.sensor}`, {
        session: sessionId,
        reading: reading.id,
        sensor: reading.sensor,
        expected: endpoint?.sensor,
      });
    }
    if (reading.pack !== null && !session?.packs.has(reading.pack)) {
      return problem('PACK_UNKNOWN', `读数 ${reading.id} 引用了设备时段 ${sessionId} 未装入的补包 ${reading.pack}`, {
        session: sessionId,
        reading: reading.id,
        pack: reading.pack,
      });
    }
    if (!this.mounts.has(this.mountKey(end, reading.mount))) {
      return problem('UNCONFIRMED_MOUNT', `读数 ${reading.id} 的安装代次 ${reading.mount} 没有接管反馈`, {
        session: sessionId,
        reading: reading.id,
        mount: reading.mount,
      });
    }
    return null;
  }

  evaluateEnd(end, sessionId) {
    const endpoint = this.endpoints.get(end);
    const problems = [];
    if (!endpoint) {
      problems.push(problem('END_UNKNOWN', `端位 ${end} 没有登记在当前连接关系中`, { end, severity: 'hard' }));
      return { end, valid: false, problems, coverage: 0, readingIds: [], serial: null, tentative: false };
    }
    const session = this.sessions.get(sessionId);
    const candidates = this.latestReadings(end, sessionId)
      .filter(reading => reading.steady && reading.mount === endpoint.mount);
    if (!endpoint.attached) {
      problems.push(problem('ATTACHMENT_UNCONFIRMED', `端位 ${end} 当前没有连接`, {
        end,
        mount: endpoint.mount,
        severity: 'hard',
      }));
    }
    if (endpoint.mount === null) {
      problems.push(problem('NO_EVIDENCE', `端位 ${end} 当前没有安装代次`, { end, severity: 'hard' }));
    }
    const sessionReadings = this.latestReadings(end, sessionId);
    const readingMounts = [...new Set(sessionReadings.map(reading => reading.mount))].sort((a, b) => a - b);
    for (const reading of sessionReadings) {
      if (!this.mounts.has(this.mountKey(end, reading.mount))) {
        problems.push(problem('UNCONFIRMED_MOUNT', `读数 ${reading.id} 的安装代次 ${reading.mount} 没有接管反馈`, {
          end,
          session: sessionId,
          mount: reading.mount,
          severity: 'hard',
        }));
      }
    }
    if (!sessionReadings.length) {
      const otherSessions = [...new Set(this.readings
        .filter(reading => reading.end === end && reading.mount === endpoint.mount)
        .map(reading => reading.session))]
        .filter(session => session !== sessionId);
      if (otherSessions.length) {
        problems.push(problem('SESSION_MISMATCH', `端位 ${end} 的压力读数位于设备时段 ${otherSessions.join('、')}，不能拼接为同一次保持`, {
          end,
          session: sessionId,
          otherSessions,
          severity: 'hard',
        }));
      } else {
        problems.push(problem('NO_EVIDENCE', `端位 ${end} 在设备时段 ${sessionId} 没有压力读数`, {
          end,
          session: sessionId,
          severity: 'hard',
        }));
      }
    } else if (!candidates.length) {
      const hasOtherMount = sessionReadings.some(reading => reading.mount !== endpoint.mount);
      if (hasOtherMount) {
        problems.push(problem('STALE_MOUNT', `端位 ${end} 的证据属于旧安装代次，当前为 ${endpoint.mount ?? '未连接'}`, {
          end,
          session: sessionId,
          currentMount: endpoint.mount,
          evidenceMounts: readingMounts,
          severity: 'hard',
        }));
      } else {
        problems.push(problem('NOT_STEADY', `端位 ${end} 在设备时段 ${sessionId} 没有报告压力保持`, {
          end,
          session: sessionId,
          severity: 'hard',
        }));
      }
    }
    if (readingMounts.length > 1) {
      const openMounts = readingMounts.filter(mount => this.mounts.get(this.mountKey(end, mount))?.attached);
      if (openMounts.length > 1) {
        problems.push(problem('MIXED_MOUNT', `端位 ${end} 在同一设备时段引用了多个仍在连接的安装代次`, {
          end,
          session: sessionId,
          mounts: openMounts,
          severity: 'hard',
        }));
      }
    }

    const mismatch = reading => this.readingMismatch(reading, end, sessionId);
    const usable = candidates.filter(reading => !mismatch(reading));
    for (const reading of candidates) {
      const trouble = mismatch(reading);
      if (trouble) problems.push({ ...trouble, end, severity: 'hard' });
    }

    if (endpoint.identity === 'unconfirmed' && endpoint.serial === null) {
      problems.push(problem('ATTACHMENT_UNCONFIRMED', `端位 ${end} 的软管身份尚未通过实际读标确认`, {
        end,
        mount: endpoint.mount,
        severity: endpoint.attached ? 'soft' : 'hard',
      }));
    } else if (endpoint.serial !== null && !this.hoses.has(endpoint.serial)) {
      problems.push(problem('HOSE_UNKNOWN', `端位 ${end} 的序号 ${endpoint.serial} 未登记`, {
        end,
        serial: endpoint.serial,
        severity: 'hard',
      }));
    }
    if (endpoint.labelConflict) {
      problems.push({ ...endpoint.labelConflict, severity: 'hard' });
    }
    if (!session) {
      problems.push(problem('SESSION_UNKNOWN', `设备时段 ${sessionId} 不存在`, { end, severity: 'hard' }));
    }

    if (!usable.length) {
      const covered = ['NO_EVIDENCE', 'STALE_MOUNT', 'NOT_STEADY', 'SESSION_MISMATCH'];
      if (!problems.some(item => covered.includes(item.code))) {
        problems.push(problem('NO_EVIDENCE', `端位 ${end} 在设备时段 ${sessionId} 没有可用读数`, {
          end,
          session: sessionId,
          severity: 'hard',
        }));
      }
      return {
        end,
        valid: false,
        problems,
        coverage: 0,
        readingIds: [],
        serial: endpoint.serial,
        tentative: false,
      };
    }

    const intervals = mergeIntervals(usable.map(reading => reading.span));
    const hardProblems = hard(problems);
    return {
      end,
      valid: hardProblems.length === 0,
      problems,
      coverage: coveredLength(intervals),
      intervals,
      readingIds: usable.map(reading => reading.id),
      serial: endpoint.serial,
      mount: endpoint.mount,
      tentative: hardProblems.length === 0 && soft(problems).length > 0,
    };
  }

  evaluateClaim(claim, { initial = false } = {}) {
    const request = this.requests.get(claim.requestId);
    const problems = [];
    if (!request) {
      problems.push(problem('REQUEST_UNKNOWN', `试验申请 ${claim.requestId} 不存在`, { severity: 'hard' }));
    }
    const ends = claim.ends;
    const perEnd = ends.map(end => this.evaluateEnd(end, claim.session));
    for (const item of perEnd) problems.push(...item.problems);

    if (ends.length > 1) {
      const attached = ends
        .map(end => ({ end, serial: this.endpoints.get(end)?.serial ?? null, attached: Boolean(this.endpoints.get(end)?.attached) }))
        .filter(item => item.attached && item.serial !== null);
      const attachedSerials = new Set(attached.map(item => item.serial));
      if (attachedSerials.size > 1) {
        problems.push(problem('HOSE_MISMATCH', '两端读到的不是同一条软管，相同接头标签不能证明连通', {
          ends: [...attachedSerials].map(serial => ({
            serial,
            ends: attached.filter(item => item.serial === serial).map(item => item.end),
          })),
          severity: 'hard',
        }));
      }
    }

    const validEnds = perEnd.filter(item => item.valid);
    const acceptedEnds = validEnds.map(item => item.end);
    const allEndsPresent = perEnd.length === ends.length && ends.every(end => perEnd.some(item => item.end === end));
    let intervals = null;
    if (validEnds.length === ends.length && validEnds.length > 0) {
      intervals = validEnds[0].intervals;
      for (const item of validEnds.slice(1)) intervals = intersectIntervals(intervals, item.intervals);
    }
    const coverage = intervals ? coveredLength(intervals) : 0;
    const duration = request?.duration ?? 0;

    if (ends.length > 1 && validEnds.length === ends.length) {
      const serials = new Set(validEnds.map(item => item.serial));
      if (serials.size > 1 && !problems.some(item => item.code === 'HOSE_MISMATCH')) {
        problems.push(problem('HOSE_MISMATCH', '两端读到的不是同一条软管，相同接头标签不能证明连通', {
          ends: [...serials].map(serial => ({ serial, ends: validEnds.filter(item => item.serial === serial).map(item => item.end) })),
          severity: 'hard',
        }));
      }
    }

    const packGens = new Set();
    const packIds = new Set();
    for (const item of perEnd) {
      for (const readingId of item.readingIds) {
        const reading = this.readings.find(entry => entry.id === readingId);
        if (reading?.pack) {
          packGens.add(this.sessions.get(claim.session)?.packs.get(reading.pack)?.generation ?? null);
          packIds.add(reading.pack);
        }
      }
    }
    if (packGens.size > 1) {
      problems.push(problem('PACK_MIX', '同一份证据混用了不同代次的补包，不能合并为同一次保持', {
        packs: [...packIds].sort(),
        generations: [...packGens].sort((a, b) => a - b),
        severity: 'hard',
      }));
    }

    if (allEndsPresent && validEnds.length === ends.length && intervals && coverage < duration) {
      problems.push(problem('COVERAGE_SHORT', `共同保持 ${coverage} 不足以覆盖试验要求 ${duration}`, {
        coverage,
        duration,
        severity: 'hard',
      }));
    }

    const hardProblems = hard(problems);
    const softProblems = soft(problems);
    let status;
    if (request && validEnds.length > 0 && validEnds.length < ends.length) {
      status = 'partial';
    } else if (hardProblems.length > 0) {
      status = 'rejected';
    } else if (validEnds.length === 0) {
      status = 'rejected';
    } else if (softProblems.length > 0) {
      status = 'provisional';
    } else if (intervals && coverage >= duration) {
      status = 'approved';
    } else {
      status = 'partial';
    }

    const evaluation = {
      at: this.#clock,
      seq: this.#seq++,
      status,
      coverage,
      duration,
      acceptedEnds,
      requiredEnds: [...ends],
      perEnd: perEnd.map(item => ({
        end: item.end,
        valid: item.valid,
        coverage: item.coverage,
        serial: item.serial,
        mount: item.mount,
        readingIds: item.readingIds,
        tentative: item.tentative,
      })),
      problems: collectProblems(problems).map(item => ({ ...item, severity: item.severity ?? 'hard' })),
    };

    const previous = claim.status;
    const codes = new Set(hardProblems.map(item => item.code));
    const wasActive = previous === 'approved' || previous === 'provisional' || previous === 'suspended';
    const identityConflict = [...codes].some(code =>
      code !== 'ATTACHMENT_UNCONFIRMED' && code !== 'NO_EVIDENCE' && code !== 'NOT_STEADY'
      && code !== 'COVERAGE_SHORT' && code !== 'STALE_MOUNT' && code !== 'SESSION_MISMATCH');
    if (previous === 'conflicted') {
      claim.status = 'conflicted';
    } else if (!initial && wasActive && hardProblems.length > 0) {
      if (identityConflict) {
        claim.status = 'conflicted';
        claim.conflictedAt = claim.conflictedAt ?? this.#clock;
        claim.conflictReason = [...codes].sort();
      } else {
        claim.status = 'suspended';
        claim.suspendedAt = this.#clock;
      }
    } else {
      claim.status = status;
    }
    this.syncAuthorizations(claim);
    claim.lastEvaluation = evaluation;
    claim.evaluations.push(evaluation);
    this.addFinding(...evaluation.problems.map(item => ({ ...item, claim: claim.id, session: claim.session })));
    return evaluation;
  }

  syncAuthorizations(claim) {
    const desired = claim.status === 'approved'
      ? 'granted'
      : claim.status === 'provisional'
        ? 'provisional'
        : claim.status === 'suspended'
          ? 'suspended'
          : 'restricted';
    for (const authorization of claim.authorizations) {
      if (authorization.status === desired) continue;
      authorization.previousStatus = authorization.status;
      authorization.status = desired;
      authorization.reason = claim.status;
      authorization.changedAt = this.#clock;
      authorization.history.push({
        at: this.#clock,
        from: authorization.previousStatus,
        status: desired,
        claimStatus: claim.status,
      });
    }
  }

  reevaluateClaims() {
    for (const claim of this.claims) {
      if (claim.status === 'conflicted') continue;
      this.evaluateClaim(claim);
    }
  }

  addFinding(...items) {
    for (const item of items) {
      const key = [item.code, item.session ?? '', item.claim ?? '', item.end ?? '', item.mount ?? '', item.reading ?? ''].join('|');
      if (!this.findings.some(finding => finding.key === key)) {
        this.findings.push({ ...item, key });
      }
    }
  }

  // --------------------------------------------------------- authorization

  authorize(claimId, benchId, options = {}) {
    const claim = this.getClaim(claimId);
    const bench = this.benches.get(benchId);
    if (!bench) fail(`台架 ${benchId} 未登记`);
    if (claim.status === 'conflicted' || claim.status === 'rejected' || claim.status === 'suspended') {
      fail(`领取记录 ${claimId} 当前状态为 ${claim.status}，不能授权下一工位`, 'CLAIM_NOT_AUTHORIZABLE');
    }
    if (claim.status === 'partial') {
      fail(`领取记录 ${claimId} 只有部分端位有据，完整用途尚未完成`, 'CLAIM_NOT_AUTHORIZABLE');
    }
    if (claim.status === 'pending') {
      fail(`领取记录 ${claimId} 尚未完成证据判别`, 'CLAIM_NOT_AUTHORIZABLE');
    }
    this.#clock += 1;
    const authorization = {
      id: `auth-${claim.authorizations.length + 1}`,
      claim: claim.id,
      bench: benchId,
      status: claim.status === 'approved' ? 'granted' : 'provisional',
      grantedAt: this.#clock,
      by: options.by ?? null,
      note: options.note ?? null,
      restrictedAt: null,
      reason: null,
      previousStatus: null,
      changedAt: null,
      history: [],
    };
    claim.authorizations.push(authorization);
    this.pushHistory('authorize', {
      claim: claim.id,
      bench: benchId,
      authorization: authorization.id,
      status: authorization.status,
    });
    return clone(authorization);
  }

  // -------------------------------------------------------------- queries

  alternatives(sessionId, options = {}) {
    const session = this.sessions.get(sessionId);
    const result = [];
    if (!session) return result;
    for (const request of this.requests.values()) {
      if (options.exclude && options.exclude.includes(request.id)) continue;
      const perEnd = request.ends.map(end => this.evaluateEnd(end, sessionId));
      const valid = perEnd.filter(item => item.valid);
      const serials = new Set(valid.map(item => item.serial));
      const intervals = valid.length
        ? valid.map(item => item.intervals).reduce((left, right) => intersectIntervals(left, right))
        : [];
      const coverage = intervals.length ? coveredLength(intervals) : 0;
      const feasible = valid.length === request.ends.length && serials.size <= 1 && coverage >= request.duration;
      const reasons = [];
      if (valid.length < request.ends.length) {
        for (const item of perEnd.filter(entry => !entry.valid)) {
          for (const trouble of hard(item.problems)) reasons.push({ ...trouble, end: item.end });
        }
      }
      if (serials.size > 1) {
        reasons.push(problem('HOSE_MISMATCH', '可用端位分属不同软管', { severity: 'hard' }));
      }
      if (valid.length === request.ends.length && coverage < request.duration) {
        reasons.push(problem('COVERAGE_SHORT', `共同保持 ${coverage} 不足以覆盖 ${request.duration}`, {
          coverage,
          duration: request.duration,
          severity: 'hard',
        }));
      }
      result.push({
        request: request.id,
        ends: request.ends,
        duration: request.duration,
        bench: request.bench,
        feasible,
        coverage,
        acceptedEnds: valid.map(item => item.end),
        reasons,
      });
    }
    return result;
  }

  sessionReport(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) fail(`设备时段 ${sessionId} 不存在`);
    const claims = session.claims.map(id => this.claimReport(id));
    const restrictions = claims
      .filter(claim => claim.status !== 'approved')
      .map(claim => ({
        claim: claim.id,
        status: claim.status,
        request: claim.request,
        ends: claim.ends,
        acceptedEnds: claim.acceptedEnds,
        problems: claim.problems,
        note: claim.status === 'partial'
          ? '已签的部分按端位保留；需要两侧的用途尚未完成'
          : claim.status === 'suspended'
            ? '保持中断或证据不足，授权暂时停用，可重新接另一试验台'
            : '连接冲突，过去的动作保留，需按当前限制选择替代试验',
      }));
    const authorizations = claims.flatMap(claim => claim.authorizations.map(auth => ({
      ...auth,
      claim: claim.id,
    })));
    return {
      session: sessionId,
      window: session.window,
      device: session.device,
      bench: session.bench,
      packs: [...session.packs.values()].map(pack => ({ ...pack })),
      readings: session.readings.map(reading => ({
        id: reading.id,
        end: reading.end,
        mount: reading.mount,
        span: [...reading.span],
        steady: reading.steady,
        pack: reading.pack,
      })),
      ends: this.currentTopology(),
      claims,
      restrictions,
      authorizations,
      alternatives: this.alternatives(sessionId),
    };
  }

  claimReport(claimId) {
    const claim = this.getClaim(claimId);
    const request = this.requests.get(claim.requestId);
    const last = claim.lastEvaluation;
    return {
      id: claim.id,
      request: claim.requestId,
      session: claim.session,
      ends: [...claim.ends],
      acceptedEnds: last ? [...last.acceptedEnds] : [],
      status: claim.status,
      coverage: last?.coverage ?? 0,
      duration: request?.duration ?? null,
      bench: claim.bench,
      problems: last ? last.problems.map(item => ({ ...item })) : [],
      tentative: claim.status === 'provisional',
      authorizations: claim.authorizations.map(item => ({ ...item })),
      evaluations: claim.evaluations.map(item => ({
        seq: item.seq,
        at: item.at,
        status: item.status,
        coverage: item.coverage,
        acceptedEnds: [...item.acceptedEnds],
        problemCodes: item.problems.map(problemItem => problemItem.code),
      })),
      createdAt: claim.createdAt,
      conflictedAt: claim.conflictedAt,
      suspendedAt: claim.suspendedAt ?? null,
    };
  }

  query(target) {
    this.#clock += 1;
    let result;
    if (this.sessions.has(target)) {
      result = { kind: 'session', ...this.sessionReport(target) };
    } else if (this.claimsById.has(target)) {
      const claim = this.claimsById.get(target);
      result = {
        kind: 'claim',
        ...this.claimReport(target),
        restrictions: claim.status === 'approved' ? [] : this.sessionReport(claim.session).restrictions.filter(item => item.claim === target),
        alternatives: this.alternatives(claim.session),
      };
    } else {
      fail(`没有名为 ${target} 的设备时段或领取记录`);
    }
    this.pushHistory('query', { target });
    return result;
  }

  // -------------------------------------------------------------- topology

  currentTopology() {
    const result = {};
    for (const endpoint of this.endpoints.values()) {
      if (!endpoint.attached) continue;
      result[endpoint.end] = endpoint.serial;
    }
    return result;
  }

  observeTopology() {
    const snapshot = { at: this.#clock, ends: this.currentTopology() };
    this.observedSnapshots.push(snapshot);
    return snapshot;
  }

  snapshotAudit() {
    const audit = {};
    for (const [name, expected] of this.expectedTopology) {
      const match = this.observedSnapshots.find(snapshot => {
        const keys = new Set([...Object.keys(snapshot.ends), ...Object.keys(expected)]);
        for (const key of keys) {
          if ((snapshot.ends[key] ?? null) !== (expected[key] ?? null)) return false;
        }
        return true;
      });
      audit[name] = {
        expected: clone(expected),
        observed: match ? clone(match.ends) : null,
        match: Boolean(match),
      };
    }
    return audit;
  }

  // --------------------------------------------------------------- events

  apply(event) {
    if (Array.isArray(event)) return this.applyArray(event);
    object(event, '事件');
    const type = text(event.type, '事件类型');
    const payload = { ...event };
    delete payload.type;
    return this.dispatch(type, payload);
  }

  applyArray(event) {
    if (!event.length) fail('事件不能为空');
    const [type, ...args] = event;
    text(type, '事件类型');
    switch (type) {
      case 'test':
        if (args.length > 2) fail('test 事件最多接受 session 和选项');
        return this.startSession(args[0], args[1] ?? {});
      case 'installPack':
        return this.installPack(args[0], args[1]);
      case 'claim':
        return this.claim(args[0], args[1], args[2] ?? {});
      case 'reconnect':
        return this.reconnect(args[0], args[1] ?? {});
      case 'rehang':
        return this.rehang(args[0], args[1] ?? {});
      case 'move':
        return this.move(args[0], args[1], args[2], args[3] ?? {});
      case 'detach':
        return this.detach(args[0], args[1] ?? {});
      case 'attach':
        return this.attach(args[0]);
      case 'readSerial':
        return this.readSerial(args[0], args[1], args[2], args[3] ?? {});
      case 'readLabel':
        return this.readLabel(args[0], args[1], args[2]);
      case 'reading':
        return this.readPressure(args[0]);
      case 'authorize':
        return this.authorize(args[0], args[1], args[2] ?? {});
      case 'query':
        return this.query(args[0]);
      case 'hose':
        return this.addHose(args[0]);
      case 'bench':
        return this.addBench(args[0]);
      case 'request':
        return this.requestTest(args[0]);
      case 'sensor':
        return this.setSensor(args[0], args[1]);
      default:
        return this.dispatch(type, args[0] ?? {});
    }
  }

  dispatch(type, payload) {
    switch (type) {
      case 'attach': return this.attach(payload);
      case 'detach': return this.detach(payload.end, payload);
      case 'reconnect': return this.reconnect(payload.end, payload);
      case 'rehang': return this.rehang(payload.end, payload);
      case 'move': return this.move(payload.end, payload.hose ?? payload.serial, payload.mount, payload);
      case 'readSerial': return this.readSerial(payload.end, payload.serial, payload.mount, payload);
      case 'readLabel': return this.readLabel(payload.end, payload.label, payload.mount);
      case 'reading': return this.readPressure(payload);
      case 'claim': return this.claim(payload.request, payload.session, payload);
      case 'authorize': return this.authorize(payload.claim, payload.bench, payload);
      case 'query': return this.query(payload.target);
      case 'test': return this.startSession(payload.session, payload);
      case 'installPack': return this.installPack(payload.session, payload);
      case 'hose': return this.addHose(payload);
      case 'bench': return this.addBench(payload);
      case 'request': return this.requestTest(payload);
      case 'sensor': return this.setSensor(payload.end, payload.sensor);
      default: return fail(`未知事件类型 ${type}`, 'UNKNOWN_EVENT');
    }
  }

  runEvents(events) {
    if (!Array.isArray(events)) fail('events 应为数组');
    const results = [];
    for (const event of events) {
      results.push(this.apply(event));
    }
    return results;
  }

  // --------------------------------------------------------------- output

  pushHistory(action, detail) {
    this.history.push({ seq: this.#seq++, at: this.#clock, action, ...detail });
  }

  report() {
    const unresolved = this.pendingMessages.filter(message => !this.sessions.has(message.session));
    const sessions = {};
    for (const id of this.sessions.keys()) sessions[id] = this.sessionReport(id);
    return {
      sessions,
      claims: this.claims.map(claim => this.claimReport(claim.id)),
      history: this.history.map(entry => clone(entry)),
      findings: this.findings.map(entry => {
        const copy = { ...entry };
        delete copy.key;
        return copy;
      }),
      unresolvedMessages: unresolved.map(message => clone(message)),
      snapshotAudit: this.snapshotAudit(),
      topology: this.currentTopology(),
    };
  }
}

export function runCase(source) {
  const service = new DeviceService(source);
  const events = source?.events;
  if (events !== undefined && !Array.isArray(events)) fail('case.events 应为数组');
  if (events) service.runEvents(events);
  return { service, report: service.report() };
}

export { ValidationError };
