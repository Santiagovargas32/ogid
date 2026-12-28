const missing='sin datos';
const fmt=(n,unit='',digits=1)=>Number.isFinite(n)?n.toFixed(digits)+' '+unit:missing;
const mib=n=>Number.isFinite(n)?fmt(n/2**20,'MiB'):missing;
const time=n=>Number.isFinite(n)?new Date(n).toLocaleString('es-ES'):missing;
const reasons={
  'wrong-mount':'montaje ausente o compartido','mount-changed':'cambió el montaje',
  'read-only':'solo lectura','inodes':'sin inodos','quota-pause':'cuota al 90 %',
  'no-margin':'sin margen','insufficient-space':'pico superior al margen',
  'probe-timeout':'disco sin respuesta','sample-stale':'medición caducada',
  'probe-failed':'falló la medición','permission':'sin permiso','symlink':'enlace simbólico',
  'write-failed':'fallo de escritura','sample-unavailable':missing,'inventory-limit':'inventario incompleto',
  'critical-pressure':'presión crítica','memory-pressure':'presión de memoria',
  'low-memory':'memoria insuficiente','io-pressure':'espera de E/S','recovery-window':'recuperación gradual'
};
export function resourceCards(storage={}){
  const v=storage?.volumes;
  if(!v)return [];
  const cards=['SSD','HDD'].map(role=>{
    const d=v[role]||{};
    const source=d.simulated?'simulado':!Number.isFinite(d.sampledAt)?'no disponible':
      !d.valid || !Number.isFinite(d.allocatedBytes) || !Number.isFinite(d.availableBytes)?'medición parcial':'medición real';
    const state=(!d.valid||d.paused)?'en pausa':d.archiveNeeded?'preparar archivo':'disponible';
    const reason=reasons[d.reason]??(d.reason?'medición fallida':state);
    const rate=d.growthBytesPerSecond;
    return {title:role+' · '+source+' · '+state,lines:[
      (d.reason?reason:'Ocupación '+fmt(d.usedBytes==null?null:100*d.usedBytes/d.quotaBytes,'%'))+(d.archiveNeeded?' · archivo necesario':''),
      'Uso '+mib(d.usedBytes)+' / '+mib(d.quotaBytes)+' · margen '+mib(d.marginBytes),
      'Libre utilizable '+mib(d.availableBytes)+' · reserva mínima '+mib(d.floorBytes),
      'Asignado '+mib(d.allocatedBytes)+' · lógico '+mib(d.logicalBytes)+' · E/S en curso '+(d.deviceQueue??missing),
      'Pico adicional '+mib(d.lastPeakBytes)+' · pendiente '+mib(d.pendingBytes),
      'Última medición '+time(d.sampledAt)+' · edad '+fmt(d.ageMs==null?null:d.ageMs/1000,'s'),
      'Crecimiento '+(Number.isFinite(rate)?fmt(rate*3600/2**20,'MiB/h'):missing)+' · hasta el límite '+fmt(d.secondsToLimit,'s',0),
      (!d.valid||d.paused)?'Reanudar con montaje válido, escritura disponible y margen para el lote.':'Aviso al '+v.warningPercent+' % · pausa opcional al '+v.pausePercent+' %'
    ]};
  });
  const p=storage.resourcePressure||{}, w=storage.walCheckpoint||{}, worker=storage.worker||{};
  const lanes=[storage,storage.queries,storage.analysis].filter(Boolean);
  const oldest=lanes.map(l=>l.oldestReader).filter(Boolean).sort((a,b)=>b.ageMs-a.ageMs)[0];
  const pending=w.lastProbe??w.lastResult;
  const last=v.lastDeferred;
  cards.push({title:'WAL y cola',lines:[
    'WAL físico '+mib(v.SSD?.walBytes)+' · sin checkpoint '+mib(pending?.pendingBytes)+(w.backpressure?' · WAL retenido':''),
    'Reutilizable dentro de SQLite '+mib(worker.reusablePages*worker.pageSize),
    'COMMIT '+fmt(storage.recentCommands?.findLast(c=>Number.isFinite(c.commitMs))?.commitMs??worker.lastCommitMs,'ms',2)+' · checkpoint '+fmt(w.lastResult?.durationMs,'ms',2),
    'En cola '+lanes.reduce((s,l)=>s+(l.queue?.pending??0),0)+' · espera más larga '+fmt(Math.max(...lanes.map(l=>l.queue?.oldestMs??0)),'ms'),
    oldest?'Lector más antiguo '+fmt(oldest.ageMs,'ms')+' · último progreso '+time(oldest.lastProgressAt):'Sin lectores activos'
  ]});
  cards.push({title:'Presión · '+(p.critical?'crítica':({normal:'normal',degraded:'degradada',recovering:'recuperando'})[p.state]||missing),lines:[
    'RAM disponible '+mib(p.availableBytes)+' · muestra '+time(p.sampledAt),
    'PSI 10 s · E/S '+fmt(p.ioFull,'%')+' · memoria '+fmt(p.memoryFull,'%')+' · CPU '+fmt(p.cpuSome,'%'),
    'Espera de CPU por E/S '+fmt(p.ioWait,'%')+' · trabajos aplazados '+((v.deferred||0)+(p.deferred||0)),
    p.reason?reasons[p.reason]||missing:'Último aplazamiento por disco · '+(last?last.role+' · '+(reasons[last.reason]||missing):'ninguno'),
    'Tras presión o fallo de escritura, reanudar por etapas con '+fmt(v.recoveryMs/1000,'s',0)+' estables.',
    'El estado del servicio no mide la confianza editorial.'
  ]});
  return cards;
}

export function generationCards(storage) {
  const g=storage?.generation;
  const live=g?.target==='HDD';
  const label=live?'HDD local':g?.target==='tmpfs'?'ensayo tmpfs':g?.laboratory?'ensayo simulado':'sin ensayo';
  const reason=g?.deferred?.reason;
  const note=g?.phase==='uncertain'?'Confirmación pendiente · '+(reasons[reason]||reason):
    reason?'Aplazado · '+(reasons[reason]||reason):
    live?(g.phase==='idle'?'Copia diaria si hay cambios':g.phase==='waiting'?'Esperando noticias':'Comprobando copia'):
    g?.phase==='idle'?'Ejercicio finalizado':g?'Ensayo en curso':'Mantenimiento desactivado';
  return [['created','Última copia creada'],['verified','Copia verificada'],['restored','Restauración probada']].map(([key,title])=>{
    const item=g?.[key];
    return {title:title+' · '+label,lines:[
      time(item?.at),item?'Duración '+fmt(item.durationMs,'ms',0):'Sin registro',
      ...(key==='created' && item?['Edad del corte '+fmt(g.ageMs/1000,'s'),mib(item.bytes)]:[]),
      ...(key==='verified' && item?['SHA-256, integridad y claves']:[]),
      ...(key==='restored' && item?['Alias, versiones y recibo comprobados']:[]),
      ...(key==='restored' && live && g.reclaim && !g.reclaim.skipped?[
        'SSD · última pasada '+g.reclaim.pages+' páginas liberadas · '+g.reclaim.reusablePages+' reutilizables',
        'Solo caché sin referencias · noticias conservadas'
      ]:[]),
      ...(g?.overdue?['Alerta · corte verificado con 24 h o más']:[]),note
    ]};
  });
}
