import assert from "node:assert/strict";
import { PNCounter, ORSet } from "../host/crdt.ts";

function runTests() {
  console.log(
    "🚀 Έναρξη δοκιμών CRDTs (PN-Counter & OR-Set Shopping Cart)...\n",
  );

  // ==================================================================
  // 1. PN-Counter: Κατανεμημένος μετρητής (π.χ. Stock / Likes)
  //    Επαλήθευση Commutativity, Associativity & Idempotency
  // ==================================================================
  const nodeA = new PNCounter("node-A");
  const nodeB = new PNCounter("node-B");
  const nodeC = new PNCounter("node-C");

  // Ταυτόχρονες αλλαγές σε 3 απομονωμένους κόμβους
  nodeA.increment(10);
  nodeA.decrement(2); // +8

  nodeB.increment(5);
  nodeB.decrement(7); // -2

  nodeC.increment(4); // +4 -> Αναμενόμενο σύνολο: 8 - 2 + 4 = 10

  // Συγχώνευση με διαφορετική σειρά & διπλότυπα μηνύματα (Idempotency)
  nodeA.merge(nodeB);
  nodeA.merge(nodeC);
  nodeA.merge(nodeB); // Διπλότυπο merge -> δεν πρέπει να αλλάξει την τιμή!

  nodeC.merge(nodeB);
  nodeC.merge(nodeA);

  nodeB.merge(nodeC);

  assert.equal(nodeA.value(), 10);
  assert.equal(nodeB.value(), 10);
  assert.equal(nodeC.value(), 10);
  console.log(
    "✅ 1. PN-Counter σύγκλιση 3 κόμβων με διπλότυπα/ανάποδα merges (value = 10): OK",
  );

  // ==================================================================
  // 2. OR-Set Shopping Cart: Network Partition & Add-Wins Semantics
  // ==================================================================
  const cartPhone = new ORSet<string>("phone");
  const cartLaptop = new ORSet<string>("laptop");

  // Αρχικός συγχρονισμός: και οι 2 συσκευές έχουν ["Γάλα", "Ψωμί"]
  cartPhone.add("Ψωμί");
  cartPhone.add("Γάλα");
  cartLaptop.merge(cartPhone);

  assert.deepEqual(cartLaptop.values(), ["Γάλα", "Ψωμί"]);

  // --- Network Partition! Οι 2 συσκευές δουλεύουν offline ---
  // Στο laptop ο χρήστης αφαιρεί το "Γάλα" και προσθέτει "Τυρί"
  cartLaptop.remove("Γάλα");
  cartLaptop.add("Τυρί");

  // Ταυτόχρονα στο κινητό προσθέτει "Αυγά" και ξαναπροσθέτει "Γάλα" (νέο tag phone:4!)
  cartPhone.add("Αυγά");
  cartPhone.add("Γάλα");

  // --- Το δίκτυο επανέρχεται: Αυτόματο Merge χωρίς Client Resolution! ---
  cartPhone.merge(cartLaptop);
  cartLaptop.merge(cartPhone);

  console.log("\n🛒 Καλάθι μετά το αυτόματο OR-Set Merge (Add-Wins):");
  console.log("   Phone: ", cartPhone.values());
  console.log("   Laptop:", cartLaptop.values());

  assert.deepEqual(
    cartPhone.values(),
    cartLaptop.values(),
    "Οι δύο κόμβοι έπρεπε να συγκλίνουν 100%!",
  );
  assert.deepEqual(cartPhone.values(), ["Αυγά", "Γάλα", "Τυρί", "Ψωμί"]);
  console.log("✅ 2. OR-Set Add-Wins σύγκλιση σε ταυτόχρονο Add/Remove: OK");

  // ==================================================================
  // 3. Causal Remove: Όταν το remove γίνει ΑΦΟΥ παρατηρηθεί το add, διαγράφεται παντού
  // ==================================================================
  cartLaptop.remove("Γάλα"); // Τώρα το laptop έχει δει και το νέο tag (phone:4)!
  cartPhone.merge(cartLaptop);

  assert.equal(
    cartPhone.has("Γάλα"),
    false,
    "Το Γάλα έπρεπε να έχει διαγραφεί μετά το causal remove",
  );
  assert.deepEqual(cartPhone.values(), ["Αυγά", "Τυρί", "Ψωμί"]);
  console.log(
    "✅ 3. OR-Set Causal Remove (διαγραφή όλων των παρατηρημένων tags): OK",
  );

  console.log("\n🎉 Όλες οι δοκιμές CRDTs πέρασαν επιτυχώς!");
}

runTests();
