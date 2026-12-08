import { createHash } from "node:crypto";
import { type Batch, type Book, type Allocation, type Transfer } from "./exchange.js";
import { Catalog } from "./catalog.js";
import { requireInput, type Bytes } from "./markup.js";

export interface Reference {
  batch: string;
  source: string;
  bytes: Bytes;
}
/** 回执上的一条点收或撤回凭证。重发的行只留凭证不再入账（applied 为 0），
 *  与既有确认重叠的行保留可确认份额（applied），其余份额挂起待复核（parked）。 */
export interface Action extends Reference {
  kind: "receive" | "return";
  copies: number;
  applied: number;
  parked: number;
}
export interface Stock {
  source: string;
  sku: string;
  language: string;
  title: string;
  edition: number;
  total: number;
  dispatched: number;
  proof: Reference;
}
export interface Ticket {
  source: string;
  ticket: string;
  site: string;
  sku: string;
  language: string;
  total: number;
  cancelled: number;
  received: number;
  proof: Reference;
  actions: Action[];
}
/** 待复核的冲突份额：新报告与既有确认重叠，挂起部分不增减库存与站点额度。 */
export interface Dispute {
  source: string;
  ticket: string;
  site: string;
  language: string;
  kind: "receive" | "return";
  reported: number;
  kept: number;
  parked: number;
  report: Reference;
  earliest: Reference;
}
/** 批次内每条调拨、点收或撤回的处置结果，随批次收据立即给出。 */
export interface Disposition {
  ticket: string;
  kind: "send" | "receive" | "return";
  copies: number;
  applied: number;
  parked: number;
  outcome: "applied" | "duplicate" | "conflict";
}
export interface Receipt {
  source: string;
  batch: string;
  edition: number;
  outcome: "accepted" | "duplicate" | "cancelled";
  bytes: Bytes;
  digest: string;
  entries: Disposition[];
}

type Data = {
  stock: Map<string,Stock>;
  tickets: Map<string,Ticket>;
  quota: Map<string,number>;
};

export const stockId = (source:string,sku:string,locale:string) => [source,sku,locale].join("/");
const ticketId = (source:string,ticket:string) => [source,ticket].join("/");
const quotaId = (site:string,locale:string) => [site,locale].join("/");

function semantics(transfer: Transfer): string {
  const entries = transfer.entries.map(entry => {
    if (entry.kind === "book") {
      const {bytes,titleBytes,...value} = entry;
      return value;
    }
    const {bytes,...value} = entry;
    return value;
  });
  return createHash("sha256").update(JSON.stringify({batch:transfer.batch,entries,cancelled:transfer.cancelled})).digest("hex");
}

function ref(batch: Batch, bytes: Bytes): Reference {
  return {batch:batch.id,source:batch.source,bytes};
}

class Change {
  readonly delta: Data = {stock:new Map(),tickets:new Map(),quota:new Map()};
  readonly disputes: Dispute[] = [];
  readonly dispositions: Disposition[] = [];
  private books = 0;

  constructor(private readonly parent: Data, private readonly catalog: Catalog, private readonly batch: Batch) {}

  private stock(sku: string, locale: string): Stock | undefined {
    const id = stockId(this.batch.source,sku,locale);
    return this.delta.stock.get(id) ?? this.parent.stock.get(id);
  }

  private ticket(id: string): Ticket | undefined {
    const key = ticketId(this.batch.source,id);
    return this.delta.tickets.get(key) ?? this.parent.tickets.get(key);
  }

  private mark(site: string, locale: string, adjustment: number, at: number): void {
    const limit = this.catalog.deliver(this.catalog.source(this.batch.source,at),site,locale,at);
    const id = quotaId(site,locale);
    const next = (this.delta.quota.get(id) ?? this.parent.quota.get(id) ?? 0)+adjustment;
    requireInput(next >= 0 && next <= limit,"site_capacity",at,"本次材料超出接收点可收份数");
    this.delta.quota.set(id,next);
  }

  book(row: Book): void {
    const {source} = this.batch;
    const at = row.bytes.from;
    const owner = this.catalog.source(source,at);
    this.catalog.collect(owner,row.language,at);
    this.books += row.copies;
    requireInput(this.books <= owner.maximum,"source_capacity",at,"本批增补数量超出来源限制");
    const before = this.stock(row.sku,row.language);
    requireInput(!before || before.edition <= row.edition,"book_order",at,"书目版次不能倒退");
    requireInput(!before || before.edition !== row.edition || before.title === row.title,
      "book_identity",at,"相同书目版次的标题不一致");
    const total = (before?.total ?? 0)+row.copies;
    requireInput(total <= 1_000_000,"stock_capacity",at,"单一书目余额超出上限");
    this.delta.stock.set(stockId(source,row.sku,row.language),{
      source,sku:row.sku,language:row.language,title:row.title,edition:row.edition,total,
      dispatched:before?.dispatched ?? 0,proof:ref(this.batch,row.titleBytes),
    });
  }

  allocation(row: Allocation): void {
    const at = row.bytes.from;
    const item = this.stock(row.sku,row.language);
    requireInput(item,"stock_missing",at,"找不到该来源的书目库存");
    const reference = ref(this.batch,row.bytes);
    const before = this.ticket(row.ticket);
    const id = ticketId(this.batch.source,row.ticket);
    const sk = stockId(this.batch.source,row.sku,row.language);
    if (row.kind === "send") {
      requireInput(!before,"ticket_exists",at,"调拨回执号已经使用");
      requireInput(item.total-item.dispatched >= row.copies,"insufficient",at,"可发份数不足");
      this.mark(row.site,row.language,row.copies,at);
      this.delta.stock.set(sk,{...item,dispatched:item.dispatched+row.copies});
      this.delta.tickets.set(id,{source:this.batch.source,ticket:row.ticket,site:row.site,sku:row.sku,language:row.language,
        total:row.copies,cancelled:0,received:0,proof:reference,actions:[]});
      this.dispositions.push({ticket:row.ticket,kind:row.kind,copies:row.copies,applied:row.copies,parked:0,outcome:"applied"});
      return;
    }
    requireInput(before && before.site === row.site && before.sku === row.sku && before.language === row.language,
      "ticket_scope",at,"回执和书目、站点或语种不一致");
    requireInput(before.actions.length < 512,"ticket_history",at,"回执所含明细超过允许数量");
    const kind = row.kind;
    if (before.actions.some(action=>action.kind === kind && action.copies === row.copies)) {
      // 同一份确认的重发（哪怕改用新批次编号）：留下凭证，不再扣减份额
      this.delta.tickets.set(id,{...before,
        actions:[...before.actions,{...reference,kind,copies:row.copies,applied:0,parked:0}]});
      this.dispositions.push({ticket:row.ticket,kind,copies:row.copies,applied:0,parked:0,outcome:"duplicate"});
      return;
    }
    const pending = before.total-before.cancelled-before.received;
    const kept = Math.min(pending,row.copies);
    const parked = row.copies-kept;
    const after = {...before,actions:[...before.actions,{...reference,kind,copies:row.copies,applied:kept,parked}]};
    if (kind === "return") {
      this.mark(row.site,row.language,-kept,at);
      this.delta.stock.set(sk,{...item,dispatched:item.dispatched-kept});
      after.cancelled += kept;
    } else {
      this.catalog.deliver(this.catalog.source(this.batch.source,at),row.site,row.language,at);
      after.received += kept;
    }
    this.delta.tickets.set(id,after);
    if (parked > 0) {
      // 重叠部分交复核：记录最早的明确凭证与本次新报告，挂起份额不影响库存与额度
      const earliest = before.actions.find(action=>action.applied>0) ?? before.proof;
      this.disputes.push({source:this.batch.source,ticket:row.ticket,site:row.site,language:row.language,
        kind,reported:row.copies,kept,parked,report:reference,earliest});
    }
    this.dispositions.push({ticket:row.ticket,kind,copies:row.copies,applied:kept,parked,
      outcome:parked>0?"conflict":"applied"});
  }
}

export class Ledger {
  private readonly data: Data = {stock:new Map(),tickets:new Map(),quota:new Map()};
  private readonly known = new Map<string,string>();
  private readonly recent = new Map<string,{edition:number;date:string}>();
  private readonly receipts: Receipt[] = [];
  private readonly disputeList: Dispute[] = [];

  constructor(readonly catalog: Catalog) {}

  books(): Stock[] {
    return [...this.data.stock.values()];
  }

  tickets(): Ticket[] {
    return [...this.data.tickets.values()];
  }

  history(): Receipt[] {
    return [...this.receipts];
  }

  disputes(): Dispute[] {
    return [...this.disputeList];
  }

  occupancy(site: string, locale: string): number {
    return this.data.quota.get(quotaId(site,locale)) ?? 0;
  }

  accept(transfer: Transfer): void {
    const {batch,bytes} = transfer;
    const {id,source,edition,date} = batch;
    const at = bytes.from;
    requireInput(this.receipts.length < 4000,"ledger_capacity",at,"单次交换的批次收据超过上限");
    this.catalog.source(source,at);
    const hash = semantics(transfer);
    const key = [source,id].join("/");
    const previous = this.known.get(key);
    if (previous !== undefined) {
      requireInput(previous === hash,"batch_identity",at,"同一批次编号的内容发生改变");
      this.receipts.push({source,batch:id,edition,bytes,outcome:"duplicate",digest:hash,entries:[]});
      return;
    }
    const recent = this.recent.get(source);
    requireInput(!recent || (recent.edition < edition && recent.date <= date),"batch_order",at,"来源批次版次或日期倒退");
    let entries: Disposition[] = [];
    if (!transfer.cancelled) {
      const transaction = new Change(this.data,this.catalog,batch);
      for (const row of transfer.entries) {
        if (row.kind === "book") transaction.book(row);
        else transaction.allocation(row);
      }
      const {stock,tickets,quota} = transaction.delta;
      const newStock = [...stock.keys()].filter(key=>!this.data.stock.has(key)).length;
      const newTickets = [...tickets.keys()].filter(key=>!this.data.tickets.has(key)).length;
      requireInput(this.data.stock.size+newStock <= 12000 && this.data.tickets.size+newTickets <= 24000,
        "ledger_capacity",at,"相异书目或回执数超过允许范围");
      for (const [id,row] of stock) this.data.stock.set(id,row);
      for (const [id,row] of tickets) this.data.tickets.set(id,row);
      for (const [id,value] of quota) this.data.quota.set(id,value);
      this.disputeList.push(...transaction.disputes);
      entries = transaction.dispositions;
    }
    this.known.set(key,hash);
    this.recent.set(source,{edition,date});
    this.receipts.push({source,batch:id,edition,bytes,outcome:transfer.cancelled?"cancelled":"accepted",digest:hash,entries});
  }
}
