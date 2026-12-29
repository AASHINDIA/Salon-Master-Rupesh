/**
 * Single source of truth for candidate profile completion.
 *
 * Required fields decide `isComplete`. Optional fields only contribute to
 * `completionPercentage` (required fields = 80%, optional fields = 20%).
 */

const hasText = (value) => typeof value === 'string' && value.trim().length > 0;

const hasValidDate = (value) => {
    if (!value) return false;
    const date = value instanceof Date ? value : new Date(value);
    return !Number.isNaN(date.getTime());
};

const hasNonEmptyArray = (value) =>
    Array.isArray(value) && value.length > 0;

const hasValidSalary = (salary) => {
    if (!salary || typeof salary !== 'object') return false;
    const min = Number(salary.min);
    const max = Number(salary.max);
    return Number.isFinite(min) && Number.isFinite(max) && min > 0 && max > 0 && max >= min;
};

const buildRequiredSections = (candidate = {}) => {
    const address = candidate.address || {};
    const idDetail = candidate.id_detail || {};
    const salary = candidate.expected_salary || {};

    return {
        basic: {
            name: hasText(candidate.name),
            gender: hasText(candidate.gender),
            date_of_birth: hasValidDate(candidate.date_of_birth),
            image: hasText(candidate.image),
        },
        contact: {
            contact_no: hasText(candidate.contact_no),
        },
        address: {
            country: hasText(address.country),
            state: hasText(address.state),
            city: hasText(address.city),
            pincode: hasText(address.pincode),
        },
        identity: {
            id_type: hasText(candidate.id_type),
            'id_detail.number': hasText(idDetail.number),
            'id_detail.front_image': hasText(idDetail.front_image),
            'id_detail.back_image': hasText(idDetail.back_image),
        },
        professional: {
            skills: hasNonEmptyArray(candidate.skills),
            services: hasNonEmptyArray(candidate.services),
            expected_salary: hasValidSalary({
                min: salary.min,
                max: salary.max,
            }),
        },
        preferences: {
            looking_for_job: hasText(candidate.looking_for_job) || hasText(candidate.looking_job_location),
            preferred_locations: hasNonEmptyArray(candidate.preferred_locations),
        },
    };
};

const buildOptionalSections = (candidate = {}) => ({
    optional: {
        education: hasNonEmptyArray(candidate.education),
        certificates: hasNonEmptyArray(candidate.certificates),
        portfolio_links: hasNonEmptyArray(candidate.portfolio_links),
        pan_no: hasText(candidate.pan_no),
    },
});

const evaluateCandidateProfile = (candidate) => {
    const requiredSections = buildRequiredSections(candidate);
    const optionalSections = buildOptionalSections(candidate);

    const missingFields = [];
    let requiredTotal = 0;
    let requiredCompleted = 0;

    for (const fields of Object.values(requiredSections)) {
        for (const [field, done] of Object.entries(fields)) {
            requiredTotal += 1;
            if (done) requiredCompleted += 1;
            else missingFields.push(field);
        }
    }

    const optionalFields = Object.values(optionalSections.optional);
    const optionalTotal = optionalFields.length;
    const optionalCompleted = optionalFields.filter(Boolean).length;
    const missingOptionalFields = Object.entries(optionalSections.optional)
        .filter(([, done]) => !done)
        .map(([field]) => field);

    const requiredRatio = requiredTotal ? requiredCompleted / requiredTotal : 1;
    const optionalRatio = optionalTotal ? optionalCompleted / optionalTotal : 0;
    const completionPercentage = Math.round(requiredRatio * 80 + optionalRatio * 20);

    const isComplete = requiredCompleted === requiredTotal;

    return {
        isComplete,
        completionPercentage,
        missingFields,
        missingOptionalFields,
        sections: {
            ...requiredSections,
            ...optionalSections,
        },
    };
};

export { evaluateCandidateProfile };
export default evaluateCandidateProfile;
