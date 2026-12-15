export const csvUploadForm = ({ csv, api }, mapping, file) => {
    const form = new FormData();
    form.append('sep', csv.sep);
    form.append('encoding', csv.encoding);
    form.append('skipLines', csv.skipLines);
    form.append('candidateNumber', api.candidateNumber);
    form.append('pruneScore', api.pruneScore);
    form.append('dateFormat', csv.dateFormat || 'dd/MM/yyyy');
    if (csv.tmpfilePersistence !== undefined) {
        form.append('tmpfilePersistence', csv.tmpfilePersistence);
    }
    for (const [field, header] of Object.entries(mapping.reverse)) {
        form.append(field, header);
    }
    if (csv.type === 'gedcom') {
        form.append('csv', new Blob([csv.csv], {type: 'text/csv;charset=utf-8;'}));
    } else {
        form.append('csv', file);
    }
    return form;
};
