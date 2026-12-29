import {photo} from '../controllers/artwork.js';
import {worldRead} from '../controllers/world.js';
import {getCountryInstability,getHotspotsV2,getIntelAnomalies} from '../controllers/intelAdvancedController.js';
import {Router} from 'express';
import {getAwareness,getNews} from '../controllers/newsController.js';
import healthRoutes from './healthRoutes.js';
import researchRoutes from './researchRoutes.js';
import newsRoutes from './newsRoutes.js';
import {AppError} from '../utils/error.js';

const router=Router();
router.use(healthRoutes);
router.get('/world/photo/:id',photo);
router.get('/world/summary',worldRead('intelligence.summary'));
router.get('/world/activity',worldRead('countries.activity'));
router.get('/world/comparison',worldRead('countries.comparison'));
router.get('/world/anomalies',worldRead('signals.anomalies'));
router.get('/world/trends',worldRead('signals.trends'));
router.get('/world/alerts',worldRead('alerts.classified'));
router.get('/admin/review-queue',worldRead('review.queue'));
router.get('/world/archive',worldRead('world.archive'));
router.get('/world/coverage',worldRead('coverage.status'));
router.get('/world/instability',worldRead('countries.instability'));
router.get('/world/history',worldRead('countries.history'));
router.get('/world/evidence',worldRead('countries.evidence'));
router.get('/country-instability',getCountryInstability);
router.get('/intel/hotspots-v2',getHotspotsV2);
router.get('/intel/anomalies',getIntelAnomalies);
router.get('/intel/advanced-snapshot',async(req,res)=>{
  const {stateManager,signalCorrelator}=req.app.locals;
  const {meta,countries,hotspots}=stateManager.getSnapshot();
  res.json({ok:true,data:{meta,countries,hotspots,anomalies:signalCorrelator.getAnomalies()}});
});
router.post('/intel/refresh',(req,res)=>{
  if(Object.keys(req.body||{}).length)return res.sendStatus(400);
  const data=res.app.locals.manualRefresh.request({clientId:req.socket.remoteAddress});
  res.status(data.httpStatus).json({ok:data.accepted,data});
});
router.get('/admin/api-limits',async(req,res)=>{
  const providers=await req.app.locals.storageManager.request('runtime.load',{kind:'limits'});
  res.json({ok:true,data:{providers,generatedAt:new Date().toISOString()}});
});
router.use(researchRoutes);
router.use('/news',newsRoutes);
router.get('/intel/news',getNews);
router.get('/intel/awareness-snapshot',getAwareness);
router.get('/intel/snapshot',(_req,res)=>res.json({ok:true,data:res.app.locals.stateManager.getSnapshot()}));
router.get('/admin/pipeline-status',(_req,res)=>{
  const {storageManager,pipelineMonitor,stateManager}=res.app.locals;
  const {databasePath,...storage}=storageManager.getStatus();
  res.json({ok:true,data:{storage,news:{corpus:stateManager.getMeta().corpus},stages:pipelineMonitor.snapshot()}});
});
router.get('/admin/history',async(req,res)=>{
  const from=new Date(Date.now()-86400000).toISOString();
  const data=await req.app.locals.business?.news.getHistory({from})??[];
  res.json({ok:true,data});
});
router.get('/admin/news-raw',async(req,res)=>{
  const {dataset='intel',page='1',pageSize='20'}=req.query;
  const valid=(value,max)=>typeof value==='string' && /^[1-9]\d*$/.test(value) && Number(value)<=max;
  if (!['intel','rss-aggregate'].includes(dataset)||!valid(page,10000)||!valid(pageSize,100)) {
    throw new AppError('Paginación inválida',400,'INVALID_PAGINATION');
  }
  const data=await req.app.locals.business.news.getFeed({
    rssOnly:dataset==='rss-aggregate',paginate:true,page:Number(page),limit:Number(pageSize)
  });
  res.json({ok:true,data:{...data,summary:{sourceMode:'sqlite-candidates',rawTotal:data.meta.totalItems,selectedTotal:req.app.locals.stateManager.getSnapshot().news.length}}});
});
export default router;
