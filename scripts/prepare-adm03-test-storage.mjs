import mongoose from 'mongoose';

import { requireTestDatabaseUri } from '../src/config/testDatabase.js';
import { businessModels, customerBusinessIndexes } from '../src/models/AdminBusiness.js';
import { User } from '../src/models/User.js';

try {
  const uri = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
  await mongoose.connect(uri, { directConnection: true, serverSelectionTimeoutMS: 4000 });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName || !hello.isWritablePrimary)
    throw new Error('Expected a loopback replica-set primary');
  for (const index of customerBusinessIndexes)
    await User.collection.createIndex(index.keys, index.options);
  for (const model of businessModels) await model.createIndexes();
  process.stdout.write('Prepared ADM-03 indexes on the disposable replica set\n');
} catch (error) {
  console.error('ADM-03 test index preparation failed (' + error.name + ')');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
