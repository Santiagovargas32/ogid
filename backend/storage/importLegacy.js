import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import {editorialArticle,editorialContext,isGeneratedDraft} from '../services/news/editorialData.js';
import { readMeta, writeMeta } from "./sqlRepositories.js";
import { AppError } from "../utils/error.js";
const checksum=text=>createHash("sha256").update(text).digest("hex");

// Offline cutover only. Original files are read, never modified or removed.
export async function importLegacy(db,runtime,{paths={}}={},admission){
  const prepared=await admission?.read(paths);
  const exists=file=>prepared?prepared.files.has(file):existsSync(file);
  if(!runtime.services)throw new AppError("Configurar repositorios antes de importar.",503,"STORAGE_NOT_READY");
  if(readMeta(db,"import.ready",false))return {replayed:true,manifests:db.prepare("SELECT source_kind,status,counts_json FROM import_manifests ORDER BY import_id").all()};
  const {news}=runtime.services,results=[];
  async function importFile(kind,file,apply){
    if(file&&!exists(file)&&["news","research"].includes(kind))throw new AppError("Falta un archivo principal de la migración; revisar las rutas y conservar los originales.",503,"STORAGE_IMPORT_SOURCE_MISSING");
    if(!file||!exists(file)){results.push({kind,status:"absent"});return;}
    const text=prepared?prepared.files.get(file):readFileSync(file,"utf8"),digest=checksum(text),id=`legacy:${checksum(file).slice(0,32)}`;
    const previous=db.prepare("SELECT * FROM import_manifests WHERE import_id=?").get(id);
    if(previous){if(previous.source_checksum!==digest)throw new AppError("El origen cambió después de una importación parcial; restaurar el candidato o empezar con otra base.",409,"STORAGE_IMPORT_SOURCE_CHANGED");results.push({kind,status:"replayed",...JSON.parse(previous.counts_json)});return;}
    if(admission)await admission.boundary();
    const counts=db.transaction(()=>{
      const value=apply(text);
      const now=new Date().toISOString();db.prepare("INSERT INTO import_manifests VALUES(?,?,?,?,?,?,?,?)").run(id,kind,digest,"legacy-verified-v1","complete",now,now,JSON.stringify(value));return value;
    }).immediate();results.push({kind,status:"complete",...counts});
  }
  await importFile("news",paths.news,text=>{
    const data=JSON.parse(text);if(data.schemaVersion!=="news-archive-v1"||!Array.isArray(data.articles))throw new AppError("Archivo de noticias inválido.",503,"ARCHIVE_RECOVERY_FAILED");
    const articles=data.articles.filter(article=>!isGeneratedDraft(article));
    for(const article of articles) {if(!article.id||!article.title||!article.receivedAt||!article.archiveLastSeenAt)throw new AppError("Artículo inválido; conservar original.",503,"ARCHIVE_RECOVERY_FAILED");news.save(editorialArticle(article));}
    for(const row of data.history || [])news.history.set(row.bucket,editorialContext(row));
    for(const key of ["revision","startedAt","lastIngestAt","capacityPrunedAt"])if(data[key]!==undefined)news[key]=data[key];news.persist();return {articles:articles.length,excluded:data.articles.length-articles.length,contexts:(data.history || []).length};
  });
  const {integrity,foreignKeys}=admission?await admission.verify():{
    integrity:db.pragma("integrity_check"),foreignKeys:db.pragma("foreign_key_check")};
  if(admission)await admission.boundary();
  if(integrity.length!==1||integrity[0].integrity_check!=="ok"||foreignKeys.length)throw new AppError("Validación de migración fallida.",503,"STORAGE_IMPORT_VERIFY_FAILED");
  writeMeta(db,"import.ready",true);writeMeta(db,"import.result",results);return {replayed:false,results,integrity,foreignKeys};
}
