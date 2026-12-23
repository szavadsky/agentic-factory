{% include 'rules/no-ceremony' %}
{% include 'rules/proportion' %}
{% include 'rules/calibration' %}
{% if MR != '' -%}

- MR
  {%- endif %}

## Output

### Primary — files

{% include 'pm/primary-files' %}

### Secondary — outcome

{% include 'outcome/contract' %}