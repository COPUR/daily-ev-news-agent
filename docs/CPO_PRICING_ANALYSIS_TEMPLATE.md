# CPO Pricing Analysis Template

## 1) Source
- `cpo_key`:
- `cpo_name`:
- `source_type`: `official | aggregator`
- `pricing_url`:
- `fetched_at_utc`:
- `source_updated_at_utc`:
- `effective_from`:

## 2) Tariff Table

### AC Soket
Tüketim
Fiyat / Birim
- `<label>`
`<price> TL/kWh`

### DC Soket
Tüketim
Fiyat / Birim
- `<label>`
`<price> TL/kWh`

### HPC Soket (if exists)
Tüketim
Fiyat / Birim
- `<label>`
`<price> TL/kWh`

## 3) Policy Object (`policy > clauses`)

```json
{
  "policy": {
    "clauses": {
      "prereq": {
        "key": "prereq",
        "title": "Prerequisite",
        "text": "<guest/deposit policy text>",
        "attributes": {
          "guest_tariff_tl_per_kwh": null,
          "guest_deposit_tl": null
        }
      },
      "penalty": {
        "key": "penalty",
        "title": "Penalty",
        "text": "<idle/parking/reservation policy text>",
        "attributes": {}
      },
      "guest_pricing": {},
      "idle_parking": {},
      "reservation_no_show": {},
      "commercial_note": {}
    }
  }
}
```

## 4) Clause Attributes (Enriched)
- `guest_tariff_tl_per_kwh`
- `guest_deposit_tl`
- `idle_fee_tl_per_minute`
- `idle_grace_minutes`
- `idle_fee_steps`: `[{ after_minutes, fee_tl }]`
- `reservation_no_show_ac_tl`
- `reservation_no_show_dc_tl`
- `effective_from`

## 5) DDD View

### Value Objects
- `CpoTariffLine`
- `CpoPolicyClause`
- `CpoPolicy`
- `CpoPricingReviewResult`

### Invariants
- `currency = TRY`
- `unit = TL/kWh`
- `unit_price_tl_per_kwh > 0`
- `connector_type in {ac, dc, other}`
- `guest_deposit_tl >= 0` when present
- `idle fee fields >= 0` when present

### Variables
- Tariff vars: `category_name`, `connector_label`, `tariff_code`, `unit_price_tl_per_kwh`
- Policy vars: `policy.clauses.prereq|penalty|guest_pricing|idle_parking|reservation_no_show|commercial_note`
- Metadata vars: `pricing_url`, `fetched_at_utc`, `notes`, `warnings`
