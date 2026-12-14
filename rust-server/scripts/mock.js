import Mock from "better-mock";
export const createRequire = () => name => {
    if (name !== "better-mock") throw Error("Unknown mock adapter");
    return Mock;
};
