/**
 * Checklist of rooms / cottages / venues for one booking (walk-in form and guest booking).
 * Each checkbox carries its item: <input type="checkbox" data-item value="ID" data-name data-price data-cap
 *   [data-day-rate] [data-images] [data-blocked]>.
 *
 *   ItemChecklist.checked(fieldset)        → [{ id, name, price, dayRate, cap, images, blocked, el }]
 *   ItemChecklist.markBooked(fieldset, ids) → greys out those items, unticks them; returns the unticked names
 *   ItemChecklist.refresh(fieldset, url, cb) → asks url for { booked: [ids] }, then markBooked; cb(unticked names)
 */
(function () {
  'use strict';
  function boxes(fs) { return fs ? Array.prototype.slice.call(fs.querySelectorAll('input[type=checkbox][data-item]')) : []; }
  function json(v, fallback) { try { return JSON.parse(v); } catch (e) { return fallback; } }
  function data(cb) {
    var d = cb.dataset;
    return {
      id: cb.value,
      name: d.name || cb.value,
      price: parseFloat(d.price || 0) || 0,
      dayRate: d.dayRate === undefined || d.dayRate === '' ? null : (parseFloat(d.dayRate) || 0),
      cap: parseInt(d.cap || '0', 10) || 0,
      images: d.images ? json(decodeURIComponent(d.images), []) : [],
      blocked: d.blocked ? json(d.blocked, []) : [],
      el: cb,
    };
  }
  function checked(fs) { return boxes(fs).filter(function (cb) { return cb.checked && !cb.disabled; }).map(data); }
  function all(fs) { return boxes(fs).map(data); }
  function markBooked(fs, ids) {
    var set = (ids || []).map(String), dropped = [];
    boxes(fs).forEach(function (cb) {
      var booked = set.indexOf(String(cb.value)) !== -1;
      var row = cb.closest('.ic-row');
      if (row) {
        row.classList.toggle('is-booked', booked);
        var flag = row.querySelector('.ic-flag');
        if (flag) flag.hidden = !booked;
      }
      if (booked && cb.checked) { cb.checked = false; dropped.push(cb.dataset.name || cb.value); }
      cb.disabled = booked;
    });
    return dropped;
  }
  var seq = 0;
  function refresh(fs, url, cb) {
    if (!fs) return;
    var mine = ++seq;
    clearTimeout(fs._icTimer);
    fs._icTimer = setTimeout(function () {
      fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : { booked: [] }; })
        .then(function (j) {
          if (mine !== seq) return;   // a newer request is on its way
          var dropped = markBooked(fs, j.booked || []);
          if (cb) cb(dropped);
        })
        .catch(function () { /* offline: the server checks again on submit */ });
    }, 200);
  }
  window.ItemChecklist = { checked: checked, all: all, markBooked: markBooked, refresh: refresh, data: data };
})();
