## Domain relationship map

50 tables across 8 domains; arrows point from dependent domain to referenced domain.


## Identity entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.


## Scopes entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.


## Expenses entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.


## Ledger entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.

## obligation_edges

## scope_balances

PK FK scope_id → scopes

PK FK scope_id → scopes

PK FK debtor_id → memberships

PK FK member_id → memberships

PK FK creditor_id → memberships

net_paise

amount_paise

revision

revision


## Private and recurring entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.

## occurrences

FK schedule_id → schedules

FK expense_id → expenses ?

FK personal_entry_id → personal_entries ?

local_date

status

1:1

PK id

N:1

## personal_entries

PK id

FK owner_id → users

FK category_id → categories

amount_paise

revision

## schedules

PK id

FK owner_id → users

FK scope_id → scopes ?

status

revision


## Files entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.

## export_jobs

FK owner_id → users

FK scope_id → scopes ?

FK attachment_id → attachments ?

status

1:1

PK id

## attachments

FK owner_id → users

FK scope_id → scopes ?

FK expense_version_id → expense_versions ?

FK personal_entry_id → personal_entries ?

FK claim_id → settlement_claims ?

object_key

status

PK id


## Reliability entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.

## reminder_events

PK id

FK scope_id → scopes

FK sender_id → users

FK recipient_id → users

idempotency_keys

scope_changes

user_sync_state

user_changes

PK id

PK FK scope_id → scopes

PK FK user_id → users

PK FK user_id → users

FK actor_id → users

PK revision

revision

PK revision


## Operations entities

Arrows: child parent; N:1 = many-to-one; 1:1 = at most one child; ? = nullable. Cross-domain FK targets are shown inside each entity.
