// GET /api/apartments-public — public list for the apartment login dropdown.
// Returns EVERY apartment (renter-occupied AND owner-occupied) so the admin
// model "all logins live under one tab" works on the client. Each row carries
// only what the login UI needs to render the dropdown, the role toggle and
// the Google button. It deliberately does NOT say which password credentials
// are set: that would publish a map of unset logins to anyone. The server
// answers that at login time (reason 'no_initial_password'). The row carries:
//   - ownerId              → linked first-class owner; the client uses this
//                            to call mode='owner' on submit
//   - hasOauth             → a Google-verified recovery email is
//                            registered for this apt (apartment_recovery)
//   - hasOwnerOauth        → ditto for the linked owner (owner_recovery)
//   - occupantType         → 'owner' or 'renter' (drives default role)
// Identifies apartments by number only — never leaks the resident's name in
// this public response.

import { json } from '../lib/util.js';

export const onRequestGet = async ({ env }) => {
  const rows = await env.DB.prepare(
    `SELECT a.id, a.number,
            CASE WHEN (ar.email IS NULL OR ar.email = '')
                 THEN 0 ELSE 1 END AS hasOauth,
            COALESCE(occ.occupant_type, 'owner') AS occupantType,
            l.owner_id AS ownerId,
            CASE WHEN (orec.email IS NULL OR orec.email = '')
                 THEN 0 ELSE 1 END AS hasOwnerOauth
       FROM apartments a
       LEFT JOIN apartment_occupancy occ ON occ.apartment_id = a.id
       LEFT JOIN apartment_recovery ar ON ar.apartment_id = a.id
       LEFT JOIN apartment_owner_link l ON l.apartment_id = a.id
       LEFT JOIN owners o ON o.id = l.owner_id
       LEFT JOIN owner_recovery orec ON orec.owner_id = o.id
      ORDER BY CAST(a.number AS INTEGER), a.number`
  ).all();
  return json({ apartments: rows.results });
};
