import type { Store } from "./store.ts";

export const DEMO_PASSWORDS = {
  owner: "KumonOwner1!",
  supervisor: "KumonSuper1!",
  staff: "KumonStaff1!",
} as const;

export function seedIfEmpty(store: Store): { seeded: boolean; familyPins: Record<string, string> } {
  if (store.listStaffUsers().length > 0) {
    return { seeded: false, familyPins: {} };
  }

  store.createStaffUser({
    username: "owner",
    displayName: "Center Owner",
    password: DEMO_PASSWORDS.owner,
    role: "owner",
  });
  store.createStaffUser({
    username: "supervisor",
    displayName: "Floor Supervisor",
    password: DEMO_PASSWORDS.supervisor,
    role: "supervisor",
  });
  store.createStaffUser({
    username: "staff",
    displayName: "Front Desk",
    password: DEMO_PASSWORDS.staff,
    role: "staff",
  });

  const chen = store.createFamily("Chen family");
  const patel = store.createFamily("Patel family");
  const nguyen = store.createFamily("Nguyen family");

  store.upsertStudent({
    ksisId: "KS-1001",
    firstName: "Ava",
    lastName: "Chen",
    familyId: chen.family.id,
  });
  store.upsertStudent({
    ksisId: "KS-1002",
    firstName: "Ava",
    lastName: "Chen",
    familyId: patel.family.id,
  });
  store.upsertStudent({
    ksisId: "KS-1003",
    firstName: "Leo",
    lastName: "Chen",
    familyId: chen.family.id,
  });
  store.upsertStudent({
    ksisId: "KS-2044",
    firstName: "Mina",
    lastName: "Patel",
    familyId: patel.family.id,
  });
  store.upsertStudent({
    ksisId: "KS-3090",
    firstName: "An",
    lastName: "Nguyen",
    familyId: nguyen.family.id,
  });

  return {
    seeded: true,
    familyPins: {
      "Chen family": chen.pin,
      "Patel family": patel.pin,
      "Nguyen family": nguyen.pin,
    },
  };
}
