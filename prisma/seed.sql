-- System categories (BR-13: "Other" is the default). Safe to re-run.
INSERT INTO categories (code, label, kind) VALUES
  ('other','Other','BOTH'), ('food','Food & dining','BOTH'), ('groceries','Groceries','BOTH'),
  ('rent','Rent','BOTH'), ('electricity','Electricity','BOTH'), ('water','Water','BOTH'),
  ('internet','Internet & Wi-Fi','BOTH'), ('maid_cook','Maid / cook','BOTH'),
  ('travel','Travel','BOTH'), ('transport','Transport','BOTH'), ('entertainment','Entertainment','BOTH'),
  ('shopping','Shopping','BOTH'), ('health','Health','BOTH'), ('gifts','Gifts','BOTH'),
  ('salary','Salary','PERSONAL'), ('other_income','Other income','PERSONAL')
ON CONFLICT (code) DO NOTHING;
