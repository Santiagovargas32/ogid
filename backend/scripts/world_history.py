"""Selected GDELT references on a separate volume. Dry run unless --apply."""
import argparse
import collections
import datetime as dt
import fcntl
import hashlib
import html
import calendar
import http.client
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import time
import urllib.parse
import urllib.request
import zipfile

BASE = Path('/srv/bitcoin/ogid/radar')
ROOT = BASE / 'historico'
MIB = 1024**2
# GeoNames countryInfo.txt (https://www.geonames.org/, CC BY 4.0).
# Do not assume FIPS == ISO, even when the code is a valid ISO code.
FIPS = {s[:2]: s[2:] for s in """
AAAW ACAG AEAE AFAF AGDZ AJAZ ALAL AMAM ANAD AOAO AQAS ARAR ASAU AUAT AVAI AYAQ BABH BBBB BCBW BDBM BEBE BFBS BGBD BHBZ BKBA BLBO BMMM BNBJ BOBY BPSB BRBR BTBT BUBG BVBV BXBN BYBI
CACA CBKH CDTD CELK CFCG CGCD CHCN CICL CJKY CKCC CMCM CNKM COCO CQMP CSCR CTCF CUCU CVCV CWCK CYCY DADK DJDJ DODM DRDO ECEC EGEG EIIE EKGQ ENEE ERER ESSV ETET EZCZ FGGF FIFI FJFJ FKFK FMFM FOFO FPPF FRFR FSTF
GAGM GBGA GGGE GHGH GIGI GJGD GKGG GLGL GMDE GPGP GQGU GRGR GTGT GVGN GYGY HAHT HKHK HMHM HOHN HRHR HUHU ICIS IDID IMIM ININ IOIO IRIR ISIL ITIT IVCI IZIQ JAJP JEJE JMJM JOJO KEKE KGKG KNKP KRKI KSKR KTCX KUKW KZKZ
LALA LELB LGLV LHLT LILR LOSK LSLI LTLS LULU LYLY MAMG MBMQ MCMO MDMD MFYT MGMN MHMS MIMW MJME MKMK MLML MNMC MOMA MPMU MRMR MTMT MUOM MVMV MXMX MYMY MZMZ NCNC NENU NFNF NGNE NHVU NING NLNL NNSX NONO NPNP NRNR NSSR NUNI NZNZ
ODSS PAPY PCPN PEPE PKPK PLPL PMPA POPT PPPG PSPW PUGW QAQA RERE RIRS RMMH RNMF RORO RPPH RQPR RSRU RWRW SASA SBPM SCKN SESC SFZA SGSN SHSH SISI SLSL SMSM SNSG SOSO SPES STLC SUSD SVSJ SWSE SXGS SYSY SZCH
TBBL TDTT THTH TITJ TKTC TLTK TNTO TOTG TPST TSTN TTTL TUTR TVTV TWTW TXTM TZTZ UCCW UGUG UKGB UPUA USUS UVBF UYUY UZUZ VCVC VEVE VIVG VMVN VQVI VTVA WANA WEPS WFWF WIEH WSWS WZSZ YMYE ZAZM ZIZW
""".split()}
REGIONS = {c: region for region, codes in json.loads(
    (Path(__file__).resolve().parents[1] / 'services/world/regions.json').read_text()).items()
           for c in codes.split()}
GEO = re.compile('ARMEDCONFLICT|MILITARY|ELECTION|PROTEST|TERROR|CEASEFIRE|DIPLOMACY|SANCTIONS|WB_.*?CONFLICT')
ECON = re.compile('ECON_|ECONOM|BANKING|INFLATION|UNEMPLOY|TRADE_|ENERGY_|FISCAL|TARIFF|INTEREST_RATE|MONETARY')
# Specific CAMEO subcodes only, not the general cooperation category.
ECON_CODES = {'061', '071', '0841', '1011', '1211', '1311', '1621', '163'}
GEO_ROOTS = {'04','05','13','14','15','16','17','18','19','20'}
SCHEMA = """
CREATE TABLE IF NOT EXISTS batches(
 key TEXT PRIMARY KEY, digest TEXT NOT NULL, receivedAt TEXT NOT NULL, rows INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS records(
 id TEXT PRIMARY KEY, date TEXT NOT NULL, country TEXT NOT NULL, region TEXT NOT NULL,
 topic TEXT NOT NULL, title TEXT, url TEXT NOT NULL, source TEXT NOT NULL,
 eventCode TEXT, detectedAt TEXT NOT NULL, batch TEXT NOT NULL REFERENCES batches(key),
 UNIQUE(date,country,topic,url));
CREATE INDEX IF NOT EXISTS geo ON records(country,date);
CREATE INDEX IF NOT EXISTS dates ON records(date,id);
CREATE INDEX IF NOT EXISTS topics ON records(topic,date);
CREATE INDEX IF NOT EXISTS regions ON records(region,date);
PRAGMA user_version=1;
"""


def parse(row, day, events):
    v = row.decode('utf-8', 'replace').rstrip('\r\n').split('\t')
    if events:
        if len(v) != 58 or v[1] != day or v[56] != day or not v[0].isdigit():
            return
        url, code, country, title = v[57], v[26], FIPS.get(v[51]), None
        if not re.fullmatch(r'\d{2,4}', code):
            return
        if code in ECON_CODES:
            topic = 'economy'
        elif v[28] in GEO_ROOTS:
            topic = 'geo'
        else:
            return
        detected = str(dt.date.fromisoformat(day))  # precision: day, never a publication time
    else:
        if len(v) != 27 or not re.fullmatch(day + r'\d{6}', v[1]):
            return
        themes = v[8][:12000]
        if ECON.search(themes):
            topic = 'economy'
        elif GEO.search(themes):
            topic = 'geo'
        else:
            return
        url, code = v[4], None
        names = [location.split('#') for location in v[10].split(';')[:80]]
        countries = collections.Counter(FIPS[x[2]] for x in names if len(x)>2 and x[2] in FIPS)
        if not countries:
            return
        country = countries.most_common(1)[0][0]  # most mentioned, not a confirmed event location
        match = re.search('<PAGE_TITLE>([^<]{6,1000})</PAGE_TITLE>', v[26])
        if not match:
            return
        title = ' '.join(html.unescape(match[1]).split())[:400]
        if re.search(r'[<>\x00-\x1f\u202a-\u202e\ufffd]', title):
            return
        detected = dt.datetime.strptime(v[1], '%Y%m%d%H%M%S').isoformat()+'Z'
    if country not in REGIONS or not re.fullmatch(r'https?://[^\s<>\\"]{6,1200}', url):
        return
    try:
        parts = urllib.parse.urlsplit(url)
        source = parts.hostname or ''
        if parts.username is not None or parts.port or not re.fullmatch(r'[a-z0-9.-]+\.[a-z]{2,24}', source):
            return
    except ValueError:
        return
    date = str(dt.date.fromisoformat(day))
    return ('gd-'+hashlib.sha256((v[0]+url).encode()).hexdigest()[:32],
            date, country, REGIONS[country], topic, title, url, source, code, detected)


def selection(data, day, events):
    rows, seen, quota, hosts = [], set(), collections.Counter(), collections.Counter()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if len(archive.infolist()) != 1 or archive.infolist()[0].file_size > 160*MIB:
            raise ValueError('invalid archive')
        with archive.open(archive.infolist()[0]) as stream:
            while line := stream.readline(MIB):
                if len(line) >= MIB:
                    raise ValueError('row too long')
                item = parse(line, day, events)
                if not item:
                    continue
                group, url, source = (item[3], item[4]), item[6], item[7]
                if url in seen or quota[group] >= 32 or hosts[group,source] >= 4:
                    continue
                seen.add(url)
                hosts[group,source] += 1
                quota[group] += 1
                rows.append(item)
    return rows


def save(db, key, digest, rows):
    return save_batches(db,[(key,digest,rows)])[0]


def save_batches(db, batches):
    db.execute('PRAGMA foreign_keys=ON')
    db.execute('PRAGMA synchronous=FULL')
    db.execute('PRAGMA temp_store=MEMORY')
    db.executescript(SCHEMA)
    counts = []
    with db:
        for key,digest,rows in batches:
            if not rows:
                raise ValueError('empty selection')
            if db.execute('SELECT 1 FROM batches WHERE key=?', (key,)).fetchone():
                counts.append(0)
                continue
            db.execute('INSERT INTO batches VALUES(?,?,?,0)', (key, digest, dt.datetime.now(dt.UTC).isoformat()))
            before = db.total_changes
            db.executemany('INSERT OR IGNORE INTO records VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                           (r+(key,) for r in rows))
            counts.append(db.total_changes-before)
            db.execute('UPDATE batches SET rows=? WHERE key=?', (counts[-1], key))
        if db.execute('PRAGMA quick_check').fetchone()[0] != 'ok' or db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('integrity')
    return counts


def guard():
    uuid = os.environ.get('OGID_RADAR_HDD_UUID')
    mount = Path('/srv/bitcoin')
    if (not uuid or not mount.is_mount() or BASE.resolve() != BASE or ROOT.resolve() != ROOT
            or BASE.stat().st_dev != mount.stat().st_dev or BASE.stat().st_dev == Path('/').stat().st_dev
            or subprocess.check_output(['findmnt','-nro','UUID','-T',str(BASE)], text=True).strip() != uuid):
        raise RuntimeError('wrong mount')
    with urllib.request.urlopen('http://127.0.0.1:3000/api/health',timeout=4) as res:
        h = json.load(res)['data']['storage']
    disk = h['volumes']['HDD']
    used = sum(max(p.stat().st_size,p.stat().st_blocks*512) for p in BASE.rglob('*') if p.is_file())
    available = os.statvfs(BASE)
    if (not disk['valid'] or disk['paused'] or disk['quotaPaused'] or disk['simulated']
            or used+disk['pendingBytes']+64*MIB >= disk['quotaBytes']*.90
            or available.f_bavail*available.f_frsize < disk['floorBytes']+64*MIB
            or available.f_favail < 1024 or h['state'] != 'ready'):
        raise RuntimeError('volume unavailable or paused')
    psi = float(Path('/proc/pressure/io').read_text().split('full avg10=')[1].split()[0])
    if psi >= 4 or h['resourcePressure']['state'] != 'normal':
        raise BlockingIOError('pressure')


def admit():
    for _ in range(90):
        try:
            return guard()
        except BlockingIOError:
            time.sleep(2)
    raise RuntimeError('pressure timeout')


def annual_dates(years, days, extra=(), today=None):
    today = today or dt.datetime.now(dt.UTC).date()
    selected = {dt.date.fromisoformat(d) for d in extra}
    for year in years:
        for month in range(1,13):
            for d in days:
                if d <= calendar.monthrange(year,month)[1]:
                    selected.add(dt.date(year,month,d))
    return sorted(str(d) for d in selected if d < today)


class Download:
    """One bounded connection. No redirects, no public API keys."""
    def __init__(self):
        self.conn = http.client.HTTPSConnection('data.gdeltproject.org',timeout=25)

    def fetch(self,key):
        for attempt in range(2):
            try:
                self.conn.request('GET','/'+key,headers={'User-Agent':'OGID historical sample/1'})
                with self.conn.getresponse() as res:
                    if res.status != 200:
                        self.conn.close()
                        if res.status == 429:
                            raise RuntimeError('upstream rate limited')
                        raise ValueError(f'HTTP {res.status}')
                    data = res.read(28*MIB+1)
                    if len(data)>28*MIB:
                        self.conn.close()
                        raise ValueError('oversize')
                    return data
            except (OSError,http.client.HTTPException):
                self.conn.close()
                if attempt:
                    raise
                time.sleep(2)


def target(date):
    # Continue a pre-existing monthly segment. New years are single files.
    stamp = dt.date.fromisoformat(date)
    monthly = ROOT / str(stamp.year) / (date[:7]+'.sqlite')
    if monthly.parent.is_symlink() or monthly.is_symlink():
        raise RuntimeError('unexpected segment')
    return monthly if monthly.is_file() else ROOT / (str(stamp.year)+'.sqlite')


def check_path(path):
    if (path.is_symlink() or path.parent.resolve()!=path.parent or path.parent.stat().st_dev!=BASE.stat().st_dev
            or (path.exists() and (path.stat().st_nlink!=1 or path.stat().st_size>512*MIB))):
        raise RuntimeError('unexpected segment')


def landmarks():
    """Curated source links with publication dates (day precision), not detected event times."""
    raw = json.loads((Path(__file__).resolve().parents[1] / 'services/world/landmarks.json').read_text())
    for item in raw:
        date, url, country = item['date'],item['url'],item['country']
        origin = urllib.parse.urlsplit(url)
        kind = item.get('kind','official')
        allowed = {'official': {'www.imf.org','www.ecb.europa.eu','www.federalreserve.gov','digitallibrary.un.org'},
                   'press': {'elpais.com','www.rtve.es'}}
        if origin.scheme!='https' or origin.netloc not in allowed[kind]:
            raise ValueError('unexpected source')
        digest = hashlib.sha256(url.encode()).hexdigest()
        region = 'EU' if country=='EU' else REGIONS[country]
        key = kind+'/'+item['episode']+'/'+digest[:32]
        row = (kind+'-'+digest[:32],date,country,region,item['topic'],item['title'],
               url,origin.hostname,None,date)
        yield target(date),key,hashlib.sha256(json.dumps(item,sort_keys=True).encode()).hexdigest(),[row]


def collect(days, apply, include_landmarks=False, extra_gkg=()):
    lock = None
    if apply:
        admit()
        ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
        lock = os.open(ROOT, os.O_DIRECTORY|os.O_NOFOLLOW)
        fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
    if include_landmarks:
        selected = collections.defaultdict(list)
        for path,key,digest,rows in landmarks():
            selected[path].append((key,digest,rows))
        for path,group in selected.items():
            if apply:
                admit()
                check_path(path)
                db = sqlite3.connect(path)
                try:
                    if db.execute('PRAGMA user_version').fetchone()[0] not in (0,1):
                        raise ValueError('incompatible segment')
                    count = sum(save_batches(db,group))
                finally:
                    db.close()
            else:
                count = len(group)
            print('landmarks',path.name,count,flush=True)
    failures = 0
    download = Download()
    groups = collections.defaultdict(list)
    for date in days:
        day = date.replace('-','')
        hour = (int(day[-2:])-1)*7 % 24
        groups[target(date)].extend([(day,False,f'gdeltv2/{day}{hour:02}0000.gkg.csv.zip'),
                                     (day,True,f'events/{day}.export.CSV.zip')])
    for stamp in extra_gkg:
        when = dt.datetime.strptime(stamp,'%Y%m%d%H%M')
        if when.minute%15 or when.date()>=dt.datetime.now(dt.UTC).date() or when.strftime('%Y%m%d%H%M')!=stamp:
            raise ValueError('invalid GKG time')
        groups[target(str(when.date()))].append((stamp[:8],False,f'gdeltv2/{stamp}00.gkg.csv.zip'))
    for path,jobs in groups.items():
        done = set()
        if apply:
            check_path(path)
            if path.exists():
                db = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
                try:
                    if db.execute('PRAGMA user_version').fetchone()[0]!=1:
                        raise ValueError('incompatible segment')
                    done = {r[0] for r in db.execute('SELECT key FROM batches')}
                finally:
                    db.close()
        jobs = [(d,e,k) for d,e,k in jobs if k not in done]
        # Bound each write to at most six selections. Only the current ZIP
        # lives in RAM. No DB or transaction is held during network waits.
        for start in range(0,len(jobs),6):
            batches = []
            for day,events,key in jobs[start:start+6]:
                try:
                    data = download.fetch(key)
                    rows = selection(data,day,events)
                    if not rows:
                        raise ValueError('no matches')
                except (OSError,ValueError,http.client.HTTPException,zipfile.BadZipFile) as exc:
                    print(key, type(exc).__name__, str(exc)[:80],flush=True)
                    failures += 1
                    continue
                batches.append((key,hashlib.sha256(data).hexdigest(),rows))
                print(key,len(rows),'regions',len({r[3] for r in rows}),'bytes',len(data),flush=True)
                del data
                time.sleep(.25)
            if batches and apply:
                admit()
                check_path(path)
                db = sqlite3.connect(path)
                try:
                    counts = save_batches(db,batches)
                    print('commit',path.name,sum(counts),flush=True)
                finally:
                    db.close()
    download.conn.close()
    if lock is not None:
        os.close(lock)
    return int(bool(failures))


if __name__ == '__main__':
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--apply',action='store_true')
    cli.add_argument('--gkg',default='',help='Extra quarter hours in UTC YYYYMMDDHHMM, comma separated')
    cli.add_argument('--landmarks',action='store_true',help='Include curated primary-source and press links to selected crises')
    cli.add_argument('--years',help='Comma-separated calendar years')
    cli.add_argument('--extra',default='',help='Additional UTC dates, YYYY-MM-DD separated by commas')
    cli.add_argument('--days',default='1,15,28', help='Comma-separated days of each month, or all')
    args = cli.parse_args()
    allowed = range(1,32) if args.days == 'all' else {int(x) for x in args.days.split(',')}
    if not set(allowed).issubset(range(1,32)):
        cli.error('days outside 1..31')
    years = {int(y) for y in (args.years or '').split(',') if y}
    if not years and not args.extra and not args.landmarks and not args.gkg:
        years.add(dt.datetime.now(dt.UTC).year)
    extra = {d for d in args.extra.split(',') if d}
    dates = annual_dates(years,allowed,extra)
    if (not dates and not args.landmarks and not args.gkg) or any(d<'2015-02-19' for d in dates):
        cli.error('Choose completed dates covered by GDELT GKG 2.1')
    raise SystemExit(collect(dates,args.apply,args.landmarks,[s for s in args.gkg.split(',') if s]))
