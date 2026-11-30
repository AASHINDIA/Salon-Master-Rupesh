export class ClaimError extends Error {
    constructor(code, message, status = 400, data = undefined) {
        super(message);
        this.name = 'ClaimError';
        this.code = code;
        this.status = status;
        this.data = data;
    }
}
