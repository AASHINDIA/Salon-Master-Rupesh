import { evaluateCandidateProfile } from '../src/services/candidateProfileCompletion.service.js';

const completeCandidate = {
    name: 'Asha Verma',
    contact_no: '9876543210',
    gender: 'female',
    date_of_birth: new Date('1995-05-10'),
    image: 'https://cdn.example.com/asha.jpg',
    address: {
        country: 'India',
        state: 'Maharashtra',
        city: 'Pune',
        pincode: '411001',
    },
    id_type: 'Aadhaar',
    id_detail: {
        number: '123412341234',
        front_image: 'https://cdn.example.com/front.jpg',
        back_image: 'https://cdn.example.com/back.jpg',
    },
    skills: [{ _id: 'skill1', name: 'Hair Styling' }],
    services: ['Hair Cut'],
    expected_salary: { min: 15000, max: 25000 },
    looking_for_job: 'india',
    preferred_locations: ['Pune'],
};

describe('evaluateCandidateProfile', () => {
    it('marks an empty profile as incomplete with 0%', () => {
        const report = evaluateCandidateProfile({});

        expect(report.isComplete).toBe(false);
        expect(report.completionPercentage).toBe(0);
        expect(report.missingFields).toEqual(
            expect.arrayContaining(['name', 'image', 'skills', 'preferred_locations'])
        );
    });

    it('marks a profile with all required fields as complete', () => {
        const report = evaluateCandidateProfile(completeCandidate);

        expect(report.isComplete).toBe(true);
        expect(report.missingFields).toEqual([]);
        expect(report.completionPercentage).toBe(80);
    });

    it('reaches 100% when optional fields are also filled', () => {
        const report = evaluateCandidateProfile({
            ...completeCandidate,
            education: [{ degree: 'B.A.', institution: 'Pune University', year: 2016 }],
            certificates: [{ name: 'Advanced Styling', issuer: 'Academy', year: 2018 }],
            portfolio_links: [{ platform: 'instagram', url: 'https://instagram.com/asha' }],
            pan_no: 'ABCDE1234F',
        });

        expect(report.isComplete).toBe(true);
        expect(report.completionPercentage).toBe(100);
        expect(report.missingOptionalFields).toEqual([]);
    });

    it('reports missing fields for a partial profile and computes percentage', () => {
        const report = evaluateCandidateProfile({
            ...completeCandidate,
            image: '',
            services: [],
            expected_salary: { min: 15000, max: 0 },
            preferred_locations: [],
        });

        expect(report.isComplete).toBe(false);
        expect(report.missingFields).toEqual(
            expect.arrayContaining(['image', 'services', 'expected_salary', 'preferred_locations'])
        );
        // 14 of 18 required fields = 77.78% of 80 -> 62
        expect(report.completionPercentage).toBe(62);
    });

    it('treats whitespace-only strings and invalid dates as missing', () => {
        const report = evaluateCandidateProfile({
            ...completeCandidate,
            name: '   ',
            contact_no: '  ',
            date_of_birth: new Date('not-a-date'),
        });

        expect(report.isComplete).toBe(false);
        expect(report.missingFields).toEqual(
            expect.arrayContaining(['name', 'contact_no', 'date_of_birth'])
        );
    });

    it('accepts looking_job_location as a fallback for looking_for_job', () => {
        const { looking_for_job, ...rest } = completeCandidate;
        const report = evaluateCandidateProfile({ ...rest, looking_job_location: 'both' });

        expect(report.isComplete).toBe(true);
    });

    it('requires salary max to be at least min', () => {
        const report = evaluateCandidateProfile({
            ...completeCandidate,
            expected_salary: { min: 25000, max: 15000 },
        });

        expect(report.isComplete).toBe(false);
        expect(report.missingFields).toContain('expected_salary');
    });
});
