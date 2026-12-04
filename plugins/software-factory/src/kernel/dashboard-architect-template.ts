/**
 * The dashboard's architect section: the latest architect report beside the
 * delivery status. Interpolated into `DASHBOARD_TEMPLATE`; Liquid parses the
 * composed page, so this fragment reads the same `summary` view.
 */
export const DASHBOARD_ARCHITECT_SECTION = `<section id="architect" class="panel" aria-labelledby="architect-heading">
  <h2 id="architect-heading">Architect {% if summary.architect.hasOutcome %}<span class="count">{{ summary.architect.decisions.size }}</span>{% endif %}</h2>
  {% if summary.architect.hasOutcome %}
  <p class="lead">{{ summary.architect.summary | escape }}</p>
  <p class="muted">iteration {{ summary.architect.iteration }}{% if summary.architect.decision %} · decision {{ summary.architect.decision | escape }}{% endif %}{% if summary.architect.record %} · <a class="record" href="{{ summary.architect.record | escape }}/" title="{{ summary.architect.record | escape }}">{{ summary.architect.record | split: "/" | last | escape }}</a>{% endif %}</p>
  <h3>Key decisions <span class="count">{{ summary.architect.decisions.size }}</span></h3>
  {% if summary.architect.decisions.size > 0 %}
  <div class="table-wrap">
  <table>
    <thead><tr><th scope="col">Decision</th><th scope="col">Options weighed</th><th scope="col">Rationale</th></tr></thead>
    <tbody>
    {% for entry in summary.architect.decisions %}
      <tr><td>{{ entry.decision | escape }}</td><td>{% if entry.options.size > 0 %}<ul class="chips">{% for option in entry.options %}<li><span class="chip">{{ option | escape }}</span></li>{% endfor %}</ul>{% else %}<span class="muted">—</span>{% endif %}</td><td><span class="answer">{{ entry.rationale | escape }}</span></td></tr>
    {% endfor %}
    </tbody>
  </table>
  </div>
  {% else %}
  <p class="empty">No key decisions recorded.</p>
  {% endif %}
  <h3>Tradeoffs <span class="count">{{ summary.architect.tradeoffs.size }}</span></h3>
  {% if summary.architect.tradeoffs.size > 0 %}
  <ul class="chips">
    {% for tradeoff in summary.architect.tradeoffs %}<li><span class="chip">{{ tradeoff | escape }}</span></li>{% endfor %}
  </ul>
  {% else %}
  <p class="empty">No tradeoff highlights recorded.</p>
  {% endif %}
  {% else %}
  <p class="empty">No architect outcome recorded yet.</p>
  {% endif %}
</section>`;
