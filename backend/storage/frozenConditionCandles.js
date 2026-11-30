import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
import {checkOperation} from '../services/shared/operationContext.js';
import {AppError} from '../utils/error.js';
import {physicalPages} from './sqlitePayloadPages.js';

const candidates = `SELECT c.open_time, (
  SELECT r.rowid FROM candle_revisions r WHERE r.instrument_id=c.instrument_id AND r.interval=c.interval
  AND r.adjustment_mode=c.adjustment_mode AND r.dataset_id=c.dataset_id
  AND r.session_key=(c.instrument_id || '|' || c.interval || '|' || c.open_time) AND r.rowid<=?
  ORDER BY r.revision DESC LIMIT 1
) AS revision_row
FROM candles c INDEXED BY candles_payload_window
WHERE c.instrument_id=? AND c.interval='5min' AND c.adjustment_mode=? AND c.dataset_id=?
  AND c.open_time<=? AND c.open_time<?
ORDER BY c.open_time DESC LIMIT ?`;

// Market Conditions consumes the canonical 5-minute source. Its opening time
// is part of the bar identity, so a new payload cannot reorder a frozen series.
// Daily session keys allow time corrections and need a different reader.
export class FrozenConditionCandles {
  constructor(db,{datasetId='provider-yahoo',watermark,maxLatePages=4}={}) {
    if(!Number.isSafeInteger(watermark) || watermark<0 || !Number.isSafeInteger(maxLatePages) || maxLatePages<0 || maxLatePages>8) {
      throw new AppError("Corte de velas inválido.",400,"INVALID_CANDLE_WATERMARK");
    }
    Object.assign(this,{db,datasetId,watermark,maxLatePages});
    this.select = db.prepare(candidates);
  }

  query({instrumentId,interval,adjustmentMode='splits',limit,to}) {
    if(interval!=="5min" || !Number.isSafeInteger(limit) || limit<1 || limit>500 ||
        !["splits","none"].includes(adjustmentMode) || !Number.isFinite(Date.parse(to))) {
      throw new AppError("Ventana de velas incompatible.",400,"INVALID_FROZEN_CANDLE_QUERY");
    }
    const cut=new Date(to).toISOString();
    const pageSize=RUNTIME_POLICY.storage.readPageRows;
    const maxPages=Math.ceil(limit/pageSize)+this.maxLatePages;
    return this.db.transaction(()=>{
      let cursor=new Date(Date.parse(cut)+1).toISOString();
      const found=[];
      for(let page=0;page<maxPages;page++){
        checkOperation();
        const rows=this.select.all(this.watermark,instrumentId,adjustmentMode,this.datasetId,cut,cursor,pageSize);
        const refs=rows.filter(row=>row.revision_row!==null)
          .slice(0,limit-found.length).map(row=>({rowid:row.revision_row,openTime:row.open_time}));
        for(const row of physicalPages(this.db,"candle_revisions",refs)){
          if(!row.payload_json)throw new AppError("Revisión de vela ausente.",409,"FROZEN_CANDLE_REVISION_MISSING");
          const bar=JSON.parse(row.payload_json);
          if(bar.openTime!==row.openTime || bar.instrumentId!==instrumentId || bar.interval!==interval) {
            throw new AppError("Identidad de vela incompatible.",409,"FROZEN_CANDLE_REVISION_MISMATCH");
          }
          found.push(bar);
        }
        if(found.length===limit || rows.length<pageSize)return found.reverse();
        cursor=rows.at(-1).open_time;
      }
      throw new AppError("Presupuesto de la ventana congelada agotado.",503,"FROZEN_CANDLE_WINDOW_INCOMPLETE");
    }).deferred();
  }
}
