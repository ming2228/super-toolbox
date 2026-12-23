export const existsSync=path=>JSON.parse(host.git("exists",JSON.stringify([path]))).value===true;
