// ReviewLoom AI inline reply generator for guide pages.
// Most visitors land on guides, not the homepage, so the first "#generator" CTA becomes a working generator.
(function () {
  var cta = document.querySelector('main a.btn[href$="#generator"], article a.btn[href$="#generator"], .prose a.btn[href$="#generator"]') || document.querySelector('a.btn[href$="#generator"]');
  if (!cta || document.getElementById('genForm')) return;
  var host = cta.closest('p') || cta;
  var label = (cta.textContent || '').trim() || 'Write my reply';
  var box = document.createElement('div');
  box.className = 'card mini-gen'; box.id = 'mini-generator';
  box.innerHTML = '<h3>Try it free: paste a review, get 3 replies</h3>' +
    '<form class="mg-form"><label>Customer review<textarea class="mg-review" rows="4" required maxlength="3000" placeholder="Paste the review you need to answer"></textarea></label>' +
    '<div class="mg-row"><label>Stars<select class="mg-rating"><option value="">Any</option><option>5</option><option>4</option><option>3</option><option>2</option><option>1</option></select></label>' +
    '<label>Tone<select class="mg-tone"><option value="warm">Warm</option><option value="professional">Professional</option><option value="upbeat">Upbeat</option><option value="apologetic">Apologetic</option></select></label>' +
    '<label>Business name (optional)<input class="mg-biz" maxlength="80"></label></div>' +
    '<button class="btn mg-btn" type="submit"></button> <button type="button" class="btn ghost mg-sample">No review handy? See a sample reply</button> <span class="small mg-note">Free, no sign-in. <a href="/#generator">More options</a></span>' +
    '<p class="err mg-err"></p><div class="mg-results"></div></form>';
  var q = function (s) { return box.querySelector(s); };
  q('.mg-btn').textContent = label;
  // Readers engage with guides but almost none scroll to a bottom-of-page generator (funnel: 0 generator_view on guides),
  // so mount it early: right after the first list under the first h2 ("The short version"), else after the intro paragraph.
  var art = cta.closest('article') || document.querySelector('article.prose');
  var firstH2 = art && art.querySelector(':scope > h2');
  var anchor = null, movedEarly = false;
  if (firstH2) { var n = firstH2.nextElementSibling; if (n && (n.tagName === 'UL' || n.tagName === 'OL')) anchor = n; }
  if (!anchor && art) anchor = art.querySelector(':scope > p:not(.small)');
  if (anchor && anchor.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING) {
    anchor.parentNode.insertBefore(box, anchor.nextSibling); movedEarly = true;
    // The original bottom CTA now jumps back up to the generator instead of leaving the page.
    cta.setAttribute('href', '#mini-generator');
    cta.addEventListener('click', function (e) {
      e.preventDefault(); if (window.rlTrack) window.rlTrack('generator_jump');
      box.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(function () { q('.mg-review').focus({ preventScroll: true }); }, 400);
    });
  } else {
    host.parentNode.replaceChild(box, host);
  }
  // Sample review matched to the guide, so curious readers can see output without having a review handy.
  var path = location.pathname, sample = { text: 'Friendly staff and quick service. They explained everything clearly and the price was fair. Will be back!', rating: '5' };
  if (/price|expensive/.test(path)) sample = { text: 'Way overpriced. Paid almost double what I expected and nobody told me about the extra fees until the end.', rating: '2' };
  else if (/1-star|negative|fake|fault/.test(path)) sample = { text: 'Terrible experience. Waited over an hour past my appointment and nobody even apologized. Never coming back.', rating: '1' };
  else if (/2-star|3-star|old-reviews|employees/.test(path)) sample = { text: 'Service was okay but slow. The front desk seemed overwhelmed and it took three calls to get an update.', rating: '3' };
  else if (/4-star/.test(path)) sample = { text: 'Great work overall and fair price. Only reason it is not 5 stars is they showed up 30 minutes late.', rating: '4' };
  else if (/no-text/.test(path)) sample = { text: '(5 stars, no written review)', rating: '5' };
  var sampleText = null; // sample replies are free and do not use the visitor's daily quota
  q('.mg-sample').addEventListener('click', function () {
    var ta = q('.mg-review'); ta.value = sample.text; sampleText = sample.text; q('.mg-rating').value = sample.rating;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    // One click to see real output: 6 of 10 guide readers saw the generator yesterday but none typed a review,
    // so the sample now fills AND submits instead of leaving a second step.
    var f = q('.mg-form'); if (f.requestSubmit) f.requestSubmit(); else q('.mg-btn').click();
  });
  // Guide CTAs sit near the bottom; give readers who already have a review an early jump link.
  var intro = document.querySelector('article.prose > p:not(.small)');
  if (!movedEarly && intro && intro.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING) {
    var jp = document.createElement('p'); jp.className = 'mg-jump';
    var ja = document.createElement('a'); ja.href = '#mini-generator'; ja.textContent = 'Have a review to answer right now? Paste it into the free reply writer \u2193';
    ja.addEventListener('click', function (e) {
      e.preventDefault(); if (window.rlTrack) window.rlTrack('generator_jump');
      box.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(function () { q('.mg-review').focus({ preventScroll: true }); }, 400);
    });
    jp.appendChild(ja); intro.parentNode.insertBefore(jp, intro.nextSibling);
  }
  q('.mg-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = q('.mg-btn'), err = q('.mg-err'), out = q('.mg-results');
    err.textContent = ''; btn.disabled = true; btn.textContent = 'Writing...';
    fetch('/api/generate', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sample: sampleText !== null && q('.mg-review').value === sampleText, review: q('.mg-review').value, rating: q('.mg-rating').value, tone: q('.mg-tone').value, businessName: q('.mg-biz').value, length: 'medium' }) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { r: r, j: j }; }); })
      .then(function (x) {
        if (!x.r.ok) {
          if (window.rlTrack) window.rlTrack(x.r.status === 429 ? 'generator_limit' : 'generator_error');
          err.textContent = x.j.error || 'Something went wrong. Please try again.';
          if (x.r.status === 429) { var a = document.createElement('a'); a.className = 'btn'; a.href = x.j.signedIn ? '/account?upgrade=1' : '/account'; a.textContent = x.j.signedIn ? 'Go Pro' : 'Sign in free for 5 a day'; err.append(' ', a); }
          return;
        }
        if (window.rlTrack) window.rlTrack('generator_use');
        out.innerHTML = '';
        (x.j.replies || []).forEach(function (t, i) {
          var d = document.createElement('div'); d.className = 'reply';
          var b = document.createElement('button'); b.type = 'button'; b.className = 'btn'; b.textContent = 'Copy';
          b.onclick = function () { navigator.clipboard.writeText(t).then(function () { b.textContent = 'Copied!'; setTimeout(function () { b.textContent = 'Copy'; }, 1500); }); };
          d.append(b, document.createTextNode('Option ' + (i + 1) + ': ' + t)); out.append(d);
        });
        if (x.j.usage && x.j.usage.remaining != null) { var n = document.createElement('p'); n.className = 'small'; var left = x.j.usage.remaining; n.textContent = (x.j.sample ? 'That sample was free. ' : '') + left + ' free repl' + (left === 1 ? 'y' : 'ies') + ' left today' + (x.j.sample ? ' for your own reviews' : '') + '. Unlimited with ReviewLoom AI Pro.'; out.append(n); }
      })
      .catch(function () { if (window.rlTrack) window.rlTrack('generator_error'); err.textContent = 'Network error. Please try again.'; })
      .then(function () { btn.disabled = false; btn.textContent = label; });
  });
})();
