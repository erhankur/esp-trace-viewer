/** Names and fields of the RISC-V registers that a debugger uses, from the RISC-V Debug Specification 1.0. */

export const DMI = {
  DATA0: 0x04,
  DMCONTROL: 0x10,
  DMSTATUS: 0x11,
  ABSTRACTCS: 0x16,
  COMMAND: 0x17,
  ABSTRACTAUTO: 0x18,
  PROGBUF0: 0x20,
  SBCS: 0x38,
  SBADDRESS0: 0x39,
  SBDATA0: 0x3c,
} as const;

const DMI_NAMES: Readonly<Record<number, string>> = {
  [DMI.DMCONTROL]: "dmcontrol",
  [DMI.DMSTATUS]: "dmstatus",
  0x12: "hartinfo",
  0x13: "haltsum1",
  0x14: "hawindowsel",
  0x15: "hawindow",
  [DMI.ABSTRACTCS]: "abstractcs",
  [DMI.COMMAND]: "command",
  [DMI.ABSTRACTAUTO]: "abstractauto",
  0x1d: "nextdm",
  0x32: "dmcs2",
  0x37: "sbaddress3",
  [DMI.SBCS]: "sbcs",
  0x40: "haltsum0",
};

/** Name of a debug module register. */
export function dmiName(address: number): string {
  const numbered = (name: string, first: number, count: number): string | null =>
    address >= first && address < first + count ? `${name}${address - first}` : null;
  return (
    DMI_NAMES[address] ??
    numbered("data", DMI.DATA0, 12) ??
    numbered("progbuf", DMI.PROGBUF0, 16) ??
    numbered("sbaddress", DMI.SBADDRESS0, 3) ??
    numbered("sbdata", DMI.SBDATA0, 4) ??
    `0x${address.toString(16)}`
  );
}

const GPRS = [
  "zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2", "s0", "s1", "a0", "a1", "a2", "a3", "a4", "a5",
  "a6", "a7", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "t3", "t4", "t5", "t6",
];

const CSRS: Readonly<Record<number, string>> = {
  0x001: "fflags", 0x002: "frm", 0x003: "fcsr",
  0x300: "mstatus", 0x301: "misa", 0x304: "mie", 0x305: "mtvec", 0x340: "mscratch", 0x341: "mepc", 0x342: "mcause",
  0x343: "mtval", 0x344: "mip",
  0x7a0: "tselect", 0x7a1: "tdata1", 0x7a2: "tdata2", 0x7a3: "tdata3", 0x7a4: "tinfo", 0x7a5: "tcontrol",
  0x7b0: "dcsr", 0x7b1: "dpc", 0x7b2: "dscratch0", 0x7b3: "dscratch1",
  0xf11: "mvendorid", 0xf12: "marchid", 0xf13: "mimpid", 0xf14: "mhartid",
};

/** Number of register x0 in an abstract command. */
export const FIRST_GPR = 0x1000;
const FIRST_FPR = 0x1020;

/** Name of the hart register with this number in an abstract command. */
export function hartRegisterName(regno: number): string {
  if (regno < FIRST_GPR) return CSRS[regno] ?? `CSR 0x${regno.toString(16)}`;
  if (regno < FIRST_FPR) return GPRS[regno - FIRST_GPR]!;
  return regno < FIRST_FPR + 32 ? `f${regno - FIRST_FPR}` : `0x${regno.toString(16)}`;
}

type BitField = readonly [name: string, high: number, low?: number];

const FIELDS: Readonly<Record<number, readonly BitField[]>> = {
  [DMI.DMCONTROL]: [
    ["haltreq", 31], ["resumereq", 30], ["hartreset", 29], ["ackhavereset", 28], ["hasel", 26], ["hartsello", 25, 16],
    ["hartselhi", 15, 6], ["setresethaltreq", 3], ["clrresethaltreq", 2], ["ndmreset", 1], ["dmactive", 0],
  ],
  [DMI.DMSTATUS]: [
    ["impebreak", 22], ["allhavereset", 19], ["anyhavereset", 18], ["allresumeack", 17], ["anyresumeack", 16],
    ["allnonexistent", 15], ["anynonexistent", 14], ["allunavail", 13], ["anyunavail", 12], ["allrunning", 11],
    ["anyrunning", 10], ["allhalted", 9], ["anyhalted", 8], ["authenticated", 7], ["authbusy", 6],
    ["hasresethaltreq", 5], ["confstrptrvalid", 4], ["version", 3, 0],
  ],
  [DMI.ABSTRACTCS]: [["progbufsize", 28, 24], ["busy", 12], ["relaxedpriv", 11], ["cmderr", 10, 8], ["datacount", 3, 0]],
  [DMI.ABSTRACTAUTO]: [["autoexecprogbuf", 31, 16], ["autoexecdata", 11, 0]],
  [DMI.SBCS]: [
    ["sbversion", 31, 29], ["sbbusyerror", 22], ["sbbusy", 21], ["sbreadonaddr", 20], ["sbaccess", 19, 17],
    ["sbautoincrement", 16], ["sbreadondata", 15], ["sberror", 14, 12], ["sbasize", 11, 5], ["sbaccess128", 4],
    ["sbaccess64", 3], ["sbaccess32", 2], ["sbaccess16", 1], ["sbaccess8", 0],
  ],
};

/** An access register command, which is type 0. */
const REGISTER_COMMAND: readonly BitField[] = [
  ["aarsize", 22, 20], ["aarpostincrement", 19], ["postexec", 18], ["transfer", 17], ["write", 16], ["regno", 15, 0],
];

/** Bits `high` to `low` of a 32-bit value. */
export const bits = (value: number, high: number, low = high): number =>
  Math.floor(value / 2 ** low) % 2 ** (high - low + 1);

/** The fields of a debug module register that are not zero, such as `allhalted, version 3`. */
export function describeFields(address: number, value: number): string {
  const fields = address === DMI.COMMAND && bits(value, 31, 24) === 0 ? REGISTER_COMMAND : (FIELDS[address] ?? []);
  return fields
    .flatMap(([name, high, low]) => {
      const v = bits(value, high, low);
      if (v === 0) return [];
      if (low === undefined) return [name];
      return [name === "regno" ? `regno ${hartRegisterName(v)}` : `${name} ${v}`];
    })
    .join(", ");
}
