import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VolumeBudget } from '../storage/volumeBudget.js';
import { storagePeak } from '../storage/resourceWork.js';
import { RUNTIME_POLICY } from '../config/runtimePolicy.js';

const policy = RUNTIME_POLICY.storage.volumeBudget;
const recovery = RUNTIME_POLICY.storage.resourcePressure.recoveryMs;
const MiB = 2 ** 20;
const denied = { code: 'STORAGE_RESOURCE_PRESSURE', notExecuted: true };
const optional = (role, amount) => ({ peaks: { [role]: amount }, writes: true, optional: true });

function setup(t, role) {
  let time = 100000;
  const gate = new VolumeBudget({ policy, now: () => time, simulated: true });
  t.after(() => gate.close());
  function observe(device, usedBytes = 0, patch = {}) {
    gate.observe(device, {
      identity: device, device, writable: true, sampledAt: time, usedBytes,
      capacityBytes: 512 * 2 ** 30, availableBytes: 128 * 2 ** 30, freeInodes: 1000, ...patch
    });
  }
  function sample(usedBytes, patch) {
    if (role === 'HDD') observe('SSD');
    observe(role, usedBytes, patch);
  }
  sample(0);
  return { gate, sample, advance: ms => { time += ms; } };
}

for (const role of ['SSD', 'HDD']) {
  const quota = policy[role].quotaBytes;
  const limit = Math.ceil(policy.pausePercent * quota / 100);
  const bytes = quota - limit;
  for (const [label, used, peak, reject] of [
    ['control por debajo del umbral con margen', limit - MiB, bytes, false],
    ['control en el umbral con margen residual', limit, bytes - MiB, true],
    ['A · parar al llegar al umbral con reserva exacta', limit, bytes, true]
  ]) {
    test(role + ' · ' + label, t => {
      const { gate, sample, advance } = setup(t, role);
      sample(Math.floor(quota * 0.8));
      gate.reserve('cola', optional(role, peak));
      advance(1000);
      sample(used);
      if (reject) {
        assert.equal(gate.status(role).paused, true);
        assert.throws(() => gate.dispatch('cola'), denied, 'Se despachó crecimiento opcional con la pausa activa');
      } else {
        assert.doesNotThrow(() => gate.dispatch('cola'));
      }
    });
  }

  function afterFailure(t, unavailableMs) {
    const { gate, sample, advance } = setup(t, role);
    const plan = optional(role, MiB);
    gate.reserve('fallo', plan);
    gate.dispatch('fallo');
    gate.finish('fallo', 'ENOSPC');
    // La primera observación concilia el ticket. El dispositivo sigue sin inodos.
    for (let elapsed = 0; elapsed < unavailableMs; elapsed += 1000) {
      sample(0, { freeInodes: 0 });
      assert.throws(() => gate.check(plan), denied);
      advance(1000);
    }
    sample(0, { freeInodes: 1000 });
    return { gate, sample, advance, plan };
  }
  test(role + ' · control de recuperación estable', t => {
    const { gate, sample, advance, plan } = afterFailure(t, 0);
    for (let elapsed = 0; elapsed < recovery; elapsed += 1000) {
      assert.throws(() => gate.check(plan), denied);
      advance(1000);
      sample(0);
    }
    assert.doesNotThrow(() => gate.check(plan));
  });
  test(role + ' · B · no contar segundos sin inodos como recuperación', t => {
    const { gate, plan } = afterFailure(t, recovery + 1000);
    assert.throws(() => gate.check(plan), denied, 'Se admitió la primera muestra con inodos sin esperar el intervalo sano');
  });
}

function readInProgress(t) {
  const { gate, sample, advance } = setup(t, 'SSD');
  const read = storagePeak('storage.verify', {}, 0, policy);
  assert.equal(read.writes, false);
  assert.equal(read.peaks.SSD, 40 * MiB);
  const floor = policy.SSD.floorBytes;
  sample(0, { availableBytes: floor + 64 * MiB });
  gate.reserve('lectura', read);
  gate.dispatch('lectura');
  advance(1000);
  // Se ha observado crecimiento en la base o el WAL. La verificación solo lee.
  sample(20 * MiB, { availableBytes: floor + 44 * MiB });
  return gate;
}

test('SSD · C1 · el crecimiento ajeno no liquida la reserva de storage.verify', t => {
  const gate = readInProgress(t);
  assert.equal(gate.status('SSD').pendingBytes / MiB, 40, 'MiB reservados por una lectura que continúa en curso');
  assert.equal(gate.free('SSD') / MiB, 4);
});
test('SSD · C2 · no volver a conceder espacio reservado', t => {
  const gate = readInProgress(t);
  assert.throws(() => gate.reserve('otra', optional('SSD', 16 * MiB)), denied, 'Se admitieron 16 MiB con 4 MiB de margen real');
});

for (const role of ['SSD','HDD']) {
  test(role+' · reserve, dispatch and batch boundary use quota independently of display reason',async t=>{
    const {gate,sample}=setup(t,role);
    const quota=policy[role].quotaBytes, limit=Math.ceil(quota*policy.pausePercent/100);
    const plan=optional(role,quota-limit);
    gate.reserve('batch',plan);
    gate.dispatch('batch');
    gate.disks[role].probe.read=()=>({...gate.disks[role].last,usedBytes:limit});
    await assert.rejects(gate.boundary('batch'),{...denied,notExecuted:false,reason:'quota-pause'});
    gate.finish('batch');
    sample(limit+1);
    assert.throws(()=>gate.reserve('optional',optional(role,1)),{...denied,reason:'quota-pause'});
    const recoveryPlan={...optional(role,quota-limit-1),optional:false};
    gate.reserve('recovery',recoveryPlan);
    assert.equal(gate.status(role).reason,'no-margin');
    assert.equal(gate.status(role).quotaPaused,true);
    gate.dispatch('recovery');
    gate.finish('recovery');
  });

  for (const code of ['ENOSPC','SQLITE_FULL','SQLITE_IOERR_WRITE']) {
    test(role+' · '+code+' requires a new healthy window after interruption at 29 s',t=>{
      const {gate,sample,advance}=setup(t,role);
      const plan=optional(role,MiB);
      for(const patch of [{freeInodes:0},{writable:false},{identity:'replaced'},
        {reason:'permission'},{availableBytes:policy[role].floorBytes},{sampledAt:1},null]){
        gate.reserve('job',plan);
        gate.dispatch('job');
        gate.finish('job',code);
        for(let i=0;i<29;i++){sample(0);advance(1000);}
        if(patch)sample(0,patch);
        else advance(policy.staleMs+1);
        for(let i=0;i<30;i++){
          sample(0,{freeInodes:null});
          assert.throws(()=>gate.check(plan),denied);
          advance(1000);
        }
        sample(0,{freeInodes:null});
        gate.check(plan);
      }
    });
  }
}

for(const order of [['read','write'],['write','read']]){
  test('only attributable WAL bytes release writer budget · '+order.join('/'),t=>{
    const {gate,sample}=setup(t,'SSD');
    const plans={read:storagePeak('storage.verify',{},0,policy),write:storagePeak('rss.fetch',{},0,policy)};
    sample(0,{walBytes:0});
    for(const id of order){gate.reserve(id,plans[id]);gate.dispatch(id);}
    sample(12*MiB,{walBytes:0});
    assert.equal(gate.status('SSD').pendingBytes,112*MiB);
    sample(32*MiB,{walBytes:20*MiB});
    assert.equal(gate.tickets.get('read').left.SSD,40*MiB);
    assert.equal(gate.tickets.get('write').left.SSD,56*MiB);
    gate.reserve('second',plans.write);
    gate.dispatch('second');
    sample(40*MiB,{walBytes:28*MiB});
    assert.equal(gate.status('SSD').pendingBytes,184*MiB);
    gate.finish('write','STORAGE_OUTCOME_UNKNOWN');
    sample(41*MiB,{walBytes:29*MiB});
    assert.equal(gate.status('SSD').pendingBytes,112*MiB);
    gate.finish('read');
    gate.finish('second');
    sample(41*MiB);
    assert.equal(gate.tickets.size,0);
  });
}

test('probe already in flight cannot reconcile a lost ACK',async t=>{
  const {gate,sample}=setup(t,'SSD');
  gate.reserve('write',optional('SSD',20*MiB));
  gate.dispatch('write');
  const pending=Promise.withResolvers();
  gate.disks.SSD.probe.read=()=>pending.promise;
  const flight=gate.refresh('SSD');
  gate.finish('write','STORAGE_OUTCOME_UNKNOWN');
  pending.resolve({...gate.disks.SSD.last,usedBytes:10*MiB});
  await flight;
  assert.equal(gate.status('SSD').pendingBytes,20*MiB);
  sample(10*MiB);
  assert.equal(gate.status('SSD').pendingBytes,0);
});
