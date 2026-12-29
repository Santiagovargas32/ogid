export function shareSamples(storage,sockets) {
  // No browser owns a timer or requests another volume sample.
  const publish=role=>{
    if(role!=='SSD'||!sockets.clientCount())return;
    const {volumes,generation,resourcePressure,walCheckpoint,worker,recentCommands,queue,oldestReader}=storage.getStatus();
    sockets.broadcast('storage:sample:v1',{volumes,generation,resourcePressure,walCheckpoint,queue,oldestReader,
      recentCommands:recentCommands.map(({commitMs})=>({commitMs})),
      rssFeeds:storage.options?.localRadar?worker?.rss?.catalogStatus?.slice(0,128).map(
        ({sourceId,label,status,lastSuccessfulCheckAt,count})=>({sourceId,label,status,lastSuccessfulCheckAt,count})):undefined,
      worker:worker&&{pageSize:worker.pageSize,reusablePages:worker.reusablePages,lastCommitMs:worker.lastCommitMs}});
  };
  storage.volumes?.on('sample',publish);
  return ()=>storage.volumes?.off('sample',publish);
}
