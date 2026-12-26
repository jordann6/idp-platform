import { readFileSync } from 'fs';
import { join } from 'path';

// catalog:fetch is Backstage's own step, and all it says about a database the
// catalog has not read yet is "Entity not found". The field has to say what to do.
describe.each(['service', 'webservice'])('the %s template', name => {
  const text = readFileSync(
    join(__dirname, '../../../../../templates', name, 'template.yaml'),
    'utf8',
  ).replace(/\s+/g, ' ');

  it('says to wait and try again when the database is not found', () => {
    expect(text).toContain('entityRef: resource:default/');
    expect(text).toContain(
      'If the run stops with "Entity ... not found", the catalog has not read the database yet. Wait a few minutes after its pull request merges, then run the template again.',
    );
  });
});
