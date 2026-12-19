import { useEffect, useState } from 'react';
import { api, fa, jl } from './life-core';

// Today-page card for My Atlas (owner only): a few numbers, then «در چنین روزی» if a memory falls on today,
// else the next planned trip, else the latest one. Links open the public site and the admin panel.
const place = x => [x.city, x.country && (x.country.name_fa || x.country.name)].filter(Boolean).join('، ');

export function AtlasHomeCard({ Card, Icon }) {
  const [d, setD] = useState(null), [err, setErr] = useState(false);
  useEffect(() => { api('/api/atlas?cal=jalali').then(setD).catch(() => setErr(true)); }, []);
  const s = d?.stats;
  // up to three entries: memories from this day in past years first, then the next planned trip, then recent trips
  const trip = (t, tag) => ({ key: 't' + t.slug, kind: tag === 'سفر بعدی' ? 'next' : 'last', href: `/atlas/trip/${t.slug}`, img: t.cover?.thumb, tag, title: t.title, sub: [place(t), t.start_date && jl(t.start_date)].filter(Boolean).join(' · ') });
  const picks = d ? [
    ...(d.on_this_day || []).slice(0, 2).map(m => ({ key: 'm' + m.id, kind: 'otd', href: `/atlas/memory/${m.id}`, img: m.media?.find(x => x.thumb)?.thumb, tag: `در چنین روزی، ${fa(m.years_ago)} سال پیش`, title: m.title || m.trip_title, sub: [m.place_name || place(m), m.trip_title !== m.title ? m.trip_title : ''].filter(Boolean).join(' · ') })),
    ...(d.upcoming || []).slice(0, 1).map(t => trip(t, 'سفر بعدی')),
    ...(d.recent_trips || []).map((t, i) => trip(t, i ? 'سفر قبلی' : 'آخرین سفر')),
  ].slice(0, 3) : [];
  return <Card className="atlas-home" icon={Icon} title="اطلس سفرها" action={<a href="/atlas">دیدن سایت ←</a>}>
    {err ? <p className="empty">اطلس در دسترس نیست.</p> : !d ? <p className="empty">در حال دریافت…</p> : <>
      <div className="ath-stats">
        {[[fa(s.countries), 'کشور'], [fa(s.cities), 'شهر'], [fa(s.trips), 'سفر'], [fa(s.world?.percent) + '٪', 'از جهان']].map(([n, l]) => <span key={l}><b>{n}</b><small>{l}</small></span>)}
      </div>
      {picks.length ? <div className="ath-list">{picks.map(p => <a key={p.key} className={`ath-pick ath-${p.kind}`} href={p.href}>
        {p.img ? <img src={p.img} alt="" loading="lazy" onError={e => { e.currentTarget.remove(); }} /> : <i aria-hidden="true">✈</i>}
        <span><em>{p.tag}</em><b>{p.title}</b>{p.sub ? <small>{p.sub}</small> : null}</span>
      </a>)}</div> : <p className="empty">هنوز سفری ثبت نشده. <a href="/?page=atlas-admin&tab=trips&trip=new">اولین سفر را بساز</a></p>}
      <div className="ath-foot"><a href="/?page=atlas-admin">مدیریت اطلس</a>{d.owner && !d.owner.public_enabled ? <small>سایت عمومی خاموش است</small> : null}</div>
    </>}
  </Card>;
}
