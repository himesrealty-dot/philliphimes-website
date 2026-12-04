/* NewBuildIQ — consumer-side integration for philliphimes.com
 *
 * Talks to the Real Estate Agentic OS backend (one app, one deploy):
 *   - reads CURATED live new-construction data  (GET /newbuildiq/public/*)
 *   - captures TAGGED leads                      (POST /lead)
 *
 * Everything degrades gracefully: if NewBuildIQ isn't enabled yet (the public
 * API 404s until ENABLE_NEWBUILDIQ=true) or the backend is unreachable, pages
 * keep their static content and the lead form falls back to a mailto. So this
 * file is safe to ship before the backend is switched on.
 *
 * To point at a custom domain later, change NEWBUILDIQ_API in one place.
 */
(function () {
  'use strict';

  var NEWBUILDIQ_API = 'https://real-estate-agentic-os-production.up.railway.app';
  var DEFAULT_CITY = 'League City';
  // Captured leads hand off to a thank-you page named by the form's data-redirect:
  // a short video on what happens next, the booking calendar (Zoom or model-home
  // tour), and a review. The list itself goes out by email as a PDF.

  // ── IDX listings links for the live community cards ────────────────────────
  // Community name (exactly as the feed returns it) -> its branded new-construction
  // saved search. Full URLs so any IDX domain / slug format works. Sub-sections
  // resolve to their parent by prefix (e.g. "Meridiana 70'" -> Meridiana,
  // "Massey Oaks Village" -> Massey Oaks). Anything unmapped falls back to the
  // city-level saved search, then the generic advanced search — never a dead end.
  var IDX_BASE = 'https://philliphimes.idxbroker.com';
  var IDX_ADVANCED = IDX_BASE + '/idx/search/advanced';
  var COMMUNITY_SEARCH = {
    // League City
    'Legacy': 'https://search.philliphimes.com/i/new-construction-legacy-league-city-philip-himes-',
    'Westland Ranch': 'https://search.philliphimes.com/i/new-construction-league-city-westland-ranch',
    'Samara': 'https://search.philliphimes.com/i/new-construction-samara',
    'Davis Harbor': 'https://search.philliphimes.com/i/new-construction-league-city-davis-harbor',
    'Pedregal': 'https://search.philliphimes.com/i/pedregal',
    // Pearland
    'Massey Oaks': 'https://search.philliphimes.com/i/new-construction---massey-oaks',
    'Alexander': 'https://search.philliphimes.com/i/new-construction-pearland-alexander',
    // Manvel
    'Meridiana': 'https://search.philliphimes.com/i/new-construction-meridiana-manvel-tx-phillip-himes',
    'Valencia': 'https://search.philliphimes.com/i/new-construction-valencia-manvel-tx-phillip-himes',
    'Pomona': 'https://search.philliphimes.com/i/new-construction-pomona-manvel-tx-phillip-himes',
    'Foxtail Palms': 'https://search.philliphimes.com/i/new-construction-foxtail-palms-manvel-tx-phillip-himes',
    'Avellino': 'https://search.philliphimes.com/i/new-construction-avellino-manvel-tx-phillip-himes',
    'Del Bello Lakes': 'https://search.philliphimes.com/i/new-construction-del-bello-lakes-manvel-tx-phillip-himes',
    // Clear Lake / Webster + Dickinson
    'Midline': 'https://search.philliphimes.com/i/new-construction-midline',
    'Peacock Isle': 'https://search.philliphimes.com/i/new-construction-peacock-isle-dickinson-tx-phillip-himes',
    // Friendswood
    'Friendswood Trails': 'https://search.philliphimes.com/i/new-construction-friendswood-trails',
    // Texas City
    'Lago Mar': 'https://search.philliphimes.com/i/new-construction-lago-mar-texas-city-tx-phillip-himes-c04dc',
    'Beacon Point': 'https://search.philliphimes.com/i/new-construction-beacon-point',
    'Pearlbrook': 'https://search.philliphimes.com/i/new-construction-pearlbrook-texas-city-tx-phillip-himes',
    'Steed Landing': 'https://search.philliphimes.com/i/new-construction-steed-landing-texas-city-tx-phillip-himes',
    'Vida Costera': 'https://search.philliphimes.com/i/new-construction-vida-costera',
    'Grand Cay Harbour': 'https://search.philliphimes.com/i/new-construction-grand-cay-harbour-texas-city-tx-phillip-himes-c04dc-4f349'
    // Intentionally unmapped (fall back to the city search): Coastal Point and
    // Westwood (both closing out), Pearland Old Townsite (scattered infill).
  };
  var CITY_SEARCH = {
    'League City': 'League-City',
    'Pearland': 'Pearland',
    'Friendswood': 'Friendswood',
    'Clear Lake': 'Clear-Lake'
  };
  // The community a subdivision belongs to. MLS lists lot-size sections as their
  // own subdivisions ("Meridiana 70'", "Massey Oaks Village"), but each saved
  // search covers ALL of a community's sections — so roll them into the parent.
  function parentName(name) {
    if (!name) return name;
    if (COMMUNITY_SEARCH[name]) return name;
    for (var key in COMMUNITY_SEARCH) {
      if (COMMUNITY_SEARCH.hasOwnProperty(key) && name.indexOf(key) === 0) return key;
    }
    return name;
  }
  function listingsUrl(name, city) {
    if (name) {
      var p = parentName(name);
      if (COMMUNITY_SEARCH[p]) return COMMUNITY_SEARCH[p];
    }
    if (city && CITY_SEARCH[city]) return IDX_BASE + '/i/' + CITY_SEARCH[city];
    return IDX_ADVANCED;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function money(v) {
    return (typeof v === 'number' && v) ? '$' + Math.round(v).toLocaleString() : null;
  }

  async function getJSON(path) {
    var r = await fetch(NEWBUILDIQ_API + path, { headers: { 'Accept': 'application/json' } });
    if (!r.ok) throw new Error('http ' + r.status);
    return r.json();
  }

  // ── public reads (curated). Always resolve; never throw into the page. ──────
  async function fetchCommunities(city) {
    try {
      var d = await getJSON('/newbuildiq/public/communities?city=' + encodeURIComponent(city || DEFAULT_CITY));
      return Array.isArray(d.communities) ? d.communities : [];
    } catch (e) { return []; }
  }
  async function fetchMarket(city, community) {
    try {
      var p = '/newbuildiq/public/market?city=' + encodeURIComponent(city || DEFAULT_CITY);
      if (community) p += '&community=' + encodeURIComponent(community);
      return await getJSON(p);
    } catch (e) { return { found: false, has_data: false }; }
  }

  // Render live, in-stock communities into #nbiq-live (which starts hidden).
  // If there's no live data (API dark or zero inventory) the block stays hidden
  // and the page's curated static content stands on its own.
  async function renderLiveCommunities(opts) {
    opts = opts || {};
    var el = document.getElementById(opts.target || 'nbiq-live');
    if (!el) return;
    var cardsWrap = el.querySelector('[data-nbiq-cards]');
    if (!cardsWrap) return;
    // Pull every requested city, tag each community with its city, then merge.
    var cities = (opts.cities && opts.cities.length) ? opts.cities : [opts.city || DEFAULT_CITY];
    var all = [];
    for (var ci = 0; ci < cities.length; ci++) {
      var list = await fetchCommunities(cities[ci]);
      for (var li = 0; li < list.length; li++) {
        if ((list[li].active_inventory || 0) > 0) { list[li].__city = cities[ci]; all.push(list[li]); }
      }
    }
    if (!all.length) return;
    // Group each subdivision under its parent community so a community shows as
    // ONE card. Sections are distinct subdivisions, so their counts add up; a
    // subdivision repeated with different casing is the same set, so count once.
    // Median price comes from the largest section (averaging medians isn't valid).
    var groups = {}, order = [];
    all.forEach(function (c) {
      var raw = String(c.name || '').trim();
      if (!raw) return;
      var p = parentName(raw), gk = p.toLowerCase();
      if (!groups[gk]) {
        groups[gk] = { name: p, __city: c.__city, active_inventory: 0,
                       builders: [], active_median_price: null, _seen: {}, _top: -1 };
        order.push(gk);
      }
      var g = groups[gk], nk = raw.toLowerCase();
      if (g._seen[nk]) return;               // same subdivision, different casing
      g._seen[nk] = 1;
      g.active_inventory += (c.active_inventory || 0);
      (c.builders || []).forEach(function (b) {
        if (b && g.builders.indexOf(b) < 0) g.builders.push(b);
      });
      if ((c.active_inventory || 0) > g._top) {
        g._top = c.active_inventory || 0;
        if (typeof c.active_median_price === 'number') g.active_median_price = c.active_median_price;
      }
    });
    var comms = order.map(function (k) { return groups[k]; });
    comms.sort(function (a, b) { return (b.active_inventory || 0) - (a.active_inventory || 0); });
    cardsWrap.innerHTML = comms.slice(0, opts.limit || 18).map(function (c) {
      var price = money(c.active_median_price);
      var builders = (c.builders || []).filter(Boolean).slice(0, 2).join(' · ');
      var meta = [c.__city, builders].filter(Boolean).join(' · ');
      var n = c.active_inventory;
      var href = listingsUrl(c.name, c.__city);
      return '<a class="community-card" href="' + esc(href) + '" target="_blank" rel="noopener" style="text-decoration:none;display:block;">'
        + '<div class="community-card__city">' + esc(c.name) + '</div>'
        + '<div class="community-card__name">' + n + ' active ' + (n === 1 ? 'home' : 'homes') + '</div>'
        + (meta ? '<div class="community-card__district">' + esc(meta) + '</div>' : '')
        + (price ? '<div class="community-card__price">Median <span>' + price + '</span></div>' : '')
        + '<div class="community-card__cta" style="margin-top:0.7rem;font-family:var(--font-heading);font-weight:700;font-size:0.8rem;color:var(--teal);">View homes →</div>'
        + '</a>';
    }).join('');
    el.style.display = '';
  }

  // ── tagged lead capture -> FastAPI /lead (NOT Netlify Forms) ───────────────
  // Opt in with <form class="nbiq-form" data-tag="new-construction-report"
  // data-source="..."> ; honeypot field name="company"; consent checkbox
  // name="sms_consent".
  function wireForms() {
    document.querySelectorAll('form.nbiq-form').forEach(function (form) {
      form.addEventListener('submit', async function (e) {
        e.preventDefault();
        var btn = form.querySelector('[type=submit]');
        var orig = btn ? btn.textContent : '';
        var data = Object.fromEntries(new FormData(form));

        // Honeypot: a filled hidden "company" field = bot. Look like success.
        if ((data.company || '').trim()) { showMsg(form, true); form.reset(); return; }
        if (!(data.email || '').trim() && !(data.phone || '').trim()) {
          alert('Please add an email or a phone number so Phil can reach you.');
          return;
        }
        var consentEl = form.querySelector('[name="sms_consent"]');
        // Lead Intake Contract v1.3 — NewBuildIQ forms are all new-construction (buyer side).
        // Granular page/PPC attribution rides as an additive src: tag (contract Q7).
        var _tags = ['buyer', 'new-construction'];
        var _ds = (form.getAttribute('data-source') || '').trim();
        if (_ds) _tags.push('src:' + _ds.replace(/:/g, '-'));
        var payload = {
          full_name: (data.name || '').trim(),   // backend needs first_name/full_name, NOT "name"
          email: (data.email || '').trim(),
          phone: (data.phone || '').trim(),
          message: (data.message || data.community || '').trim(),
          consent: consentEl ? consentEl.checked : !!data.consent,
          source: 'new-construction',                 // contract: source = intent
          tags: _tags,                                // side + intent (+ src: attribution)
          company: data.company || ''
        };
        // Forward any contact.<key> inputs (GHL custom-field keys) as top-level body keys.
        Object.keys(data).forEach(function (k) {
          if (k.indexOf('contact.') === 0 && String(data[k]).trim() !== '') payload[k] = data[k];
        });
        // The community select is a real GHL field, not just note text. Until the key
        // exists in GHL the backend preserves it in the lead note and warns Phil to
        // create it — never dropped (Lead Intake Contract v1.3.1 § Custom fields).
        var community = (data.community || '').trim();
        if (community) payload['contact.lead_community'] = community;
        if (btn) { btn.textContent = 'Sending...'; btn.disabled = true; }
        try {
          var r = await fetch('/lead', { // same-origin → netlify/functions/lead.js → GHL
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          if (!r.ok) throw new Error('http ' + r.status);
          // Lead captured. Opted-in forms hand off to the thank-you page, where the
          // booking calendar is the conversion an inline thank-you message was
          // missing. Identity rides in localStorage, NEVER the url: no personal data
          // in query strings.
          //   data-redirect="<page>"  the destination
          //   data-offer="report"     swaps the noun on the thank-you page, for forms
          //                           whose offer isn't the incentive list
          var dest = (form.getAttribute('data-redirect') || '').trim();
          if (dest) {
            try {
              localStorage.setItem('nbiq_lead', JSON.stringify({
                name: payload.full_name, email: payload.email, phone: payload.phone
              }));
            } catch (e) { /* private mode: the page just skips the greeting */ }
            var url = dest + (dest.indexOf('?') === -1 ? '?' : '&')
              + 'city=' + encodeURIComponent(cityOf(form));
            if (community) url += '&community=' + encodeURIComponent(community);
            var offer = (form.getAttribute('data-offer') || '').trim();
            if (offer) url += '&offer=' + encodeURIComponent(offer);
            location.href = url;
            return;
          }
          showMsg(form, true); form.reset();
        } catch (err) {
          showMsg(form, false); // mailto fallback — a lead is never lost
        } finally {
          if (btn) { btn.textContent = orig; btn.disabled = false; }
        }
      });
    });
  }

  // Which market the lead is shopping. A community <select> carries the city on the
  // chosen <option data-city>, so a Manvel pick from a League-City-defaulted form
  // still hands off the right market. Falls back to the form, then the default.
  function cityOf(form) {
    var sel = form.querySelector('select[name="community"]');
    var opt = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
    var fromOption = opt && opt.getAttribute('data-city');
    return (fromOption || form.getAttribute('data-city') || DEFAULT_CITY).trim();
  }

  function showMsg(form, ok) {
    var prev = form.parentNode.querySelector('.nbiq-form__msg');
    if (prev) prev.remove();
    var msg = document.createElement('div');
    msg.className = 'nbiq-form__msg';
    msg.style.cssText = 'margin-top:1rem;padding:0.9rem 1.1rem;border-radius:10px;'
      + 'font-size:0.92rem;line-height:1.5;'
      + (ok ? 'background:#e8f3f6;color:#0a5c6e;border:1px solid rgba(32,137,160,0.35);'
            : 'background:#fff5e6;color:#7a4f00;border:1px solid rgba(201,164,85,0.5);');
    if (ok) {
      msg.textContent = '✓ Got it — Phil will send you the current new-construction details shortly. '
        + 'Tip: register with him before visiting a model home so your representation is protected.';
    } else {
      msg.innerHTML = "Couldn't submit just now. Please email "
        + "<a href='mailto:phil@philliphimes.com' style='color:inherit;text-decoration:underline;'>phil@philliphimes.com</a>"
        + ' or call (832) 338-4561 and Phil will get right back to you.';
    }
    form.parentNode.insertBefore(msg, form.nextSibling);
    setTimeout(function () { msg.remove(); }, 10000);
  }

  function init() {
    wireForms();
    var live = document.getElementById('nbiq-live');
    if (live) {
      var cs = live.getAttribute('data-cities');   // e.g. "League City,Pearland,Manvel"
      renderLiveCommunities(cs
        ? { cities: cs.split(',').map(function (s) { return s.trim(); }).filter(Boolean) }
        : { city: live.getAttribute('data-city') || DEFAULT_CITY });
    }
  }
  if (document.readyState !== 'loading') init();
  else document.addEventListener('DOMContentLoaded', init);

  // Expose for pages that want to drive it directly.
  window.NewBuildIQ = {
    api: NEWBUILDIQ_API,
    fetchCommunities: fetchCommunities,
    fetchMarket: fetchMarket,
    renderLiveCommunities: renderLiveCommunities
  };
})();
