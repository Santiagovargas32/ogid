import io
import sqlite3
import unittest
import zipfile
import world_history as history


class HistoryTests(unittest.TestCase):
    def test_multiple_years(self):
        dates = history.annual_dates([2020,2021],[1,15,28,29],['2021-08-16'])
        self.assertIn('2020-02-29',dates)
        self.assertNotIn('2021-02-29',dates)
        self.assertIn('2021-08-16',dates)
        self.assertEqual(len(dates),96)
        self.assertEqual(history.target('2020-01-15'),history.target('2020-12-28'))

    def test_special_sources(self):
        editions = list(history.landmarks())
        self.assertEqual(len(editions),len({item[1] for item in editions}))
        self.assertEqual({item[0].stem for item in editions},{'2001','2002','2008','2010','2011','2012'})
        self.assertEqual({item[1].split('/')[1] for item in editions if item[1].startswith('press/')},
                         {'argentina','uruguay','september-11','financial','sovereign'})
        db = sqlite3.connect(':memory:')
        with self.assertRaises(ValueError):
            history.save_batches(db,[editions[0][1:],('missing','test',[])])
        self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0],0)
        db.close()

    def test_isolated_batches(self):
        v = ['']*58
        v[0],v[1],v[26],v[28],v[51],v[56],v[57] = '100','20260101','190','19','SP','20260101','https://example.org/a'
        data = io.BytesIO()
        with zipfile.ZipFile(data,'w') as f:
            f.writestr('batch',('\t'.join(v)+'\n')*10)
        rows = history.selection(data.getvalue(),v[1],True)
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0][2:6],('ES','EU','geo',None))
        db = sqlite3.connect(':memory:')
        self.assertEqual(history.save(db,'file','test',rows),1)
        self.assertEqual(history.save(db,'file','test',rows),0)
        self.assertEqual(history.save(db,'file2','new',rows),0)
        self.assertEqual(db.execute('SELECT count(*) FROM records').fetchone()[0],1)
        db.close()

    def test_mentions_not_publication(self):
        v = ['']*27
        v[0],v[1],v[4],v[8],v[10],v[26] = 'abc','20260201120000','https://example.org/1','ECON_INFLATION','1#Germany#GM#','<PAGE_TITLE>Inflation &amp; rates</PAGE_TITLE>'
        row = history.parse('\t'.join(v).encode(),'20260201',False)
        self.assertEqual(row[2:6],('DE','EU','economy','Inflation & rates'))
        self.assertEqual(row[-1],'2026-02-01T12:00:00Z')
        v[4]='javascript:alert(1)'
        self.assertIsNone(history.parse('\t'.join(v).encode(),'20260201',False))


if __name__ == '__main__':
    unittest.main()
