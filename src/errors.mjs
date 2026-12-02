export class ValidationError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

export function fail(message, code) {
  throw new ValidationError(message, code);
}

export const PROBLEM_TEXT = {
  HOSE_MISMATCH: '两端读到的不是同一条软管，相同接头标签不能证明连通',
  STALE_MOUNT: '证据属于已经拆换的安装代次',
  SENSOR_MISMATCH: '压力读数不属于该端位登记的传感器',
  PACK_MIX: '同一份证据混用了不同代次的补包',
  PACK_GENERATION_MISMATCH: '补包代次与安装代次或设备时段不一致',
  MIXED_MOUNT: '同一端位在同一设备时段内混用了多个安装代次',
  NOT_STEADY: '端点未报告压力保持',
  LABEL_CONFLICT: '接头实际读标与该软管登记标签冲突',
  INVALID_READING: '压力读数不满足接入条件',
  NO_EVIDENCE: '该端位在当前设备时段没有压力保持读数',
  SESSION_MISMATCH: '该端位的证据位于另一个设备时段，不能拼接为同一次保持',
  ATTACHMENT_UNCONFIRMED: '接头已经拆下，身份尚未通过实际读标重新确认',
  UNCONFIRMED_MOUNT: '读数引用的安装代次没有对应的接管反馈',
  UNCONFIRMED_CONNECTIVITY: '支路连通关系尚未确认',
  COVERAGE_SHORT: '共同的压力保持时间不足以覆盖试验要求',
  LABEL_AMBIGUOUS: '仅凭接头标签无法区分同标签的软管',
  SESSION_WINDOW: '读数落在设备时段之外',
  DEVICE_MISMATCH: '读数不属于该设备时段的设备',
  PACK_UNKNOWN: '读数引用了该设备时段未装入的补包',
  HOLD_INTERRUPTED: '接头曾经拆下，旧保持不能跨过中断继续使用',
  REHANG_UNCONFIRMED: '挂回原位但没有实际读标，无法区分同一软管与换件',
  SESSION_UNKNOWN: '引用的设备时段不存在',
  REQUEST_UNKNOWN: '试验申请不存在',
  END_UNKNOWN: '端位没有登记在当前连接关系中',
  HOSE_UNKNOWN: '软管序号未登记',
};

export function problem(code, message, details = {}) {
  return { code, message: message ?? PROBLEM_TEXT[code] ?? code, ...details };
}
