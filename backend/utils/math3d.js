'use strict';

// Minimal 3D math primitives matching Three.js column-major Matrix4, Hamilton
// Quaternion and linear-sRGB Color semantics without bundling the 35 MB WebGL library.

function srgbToLinear(c) {
    return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

class Vector3 {
    constructor(x = 0, y = 0, z = 0) {
        this.x = x;
        this.y = y;
        this.z = z;
    }

    fromArray(array, offset = 0) {
        this.x = array[offset];
        this.y = array[offset + 1];
        this.z = array[offset + 2];
        return this;
    }

    toArray() {
        return [this.x, this.y, this.z];
    }

    clone() {
        return new Vector3(this.x, this.y, this.z);
    }

    add(v) {
        this.x += v.x;
        this.y += v.y;
        this.z += v.z;
        return this;
    }

    sub(v) {
        this.x -= v.x;
        this.y -= v.y;
        this.z -= v.z;
        return this;
    }

    multiply(v) {
        this.x *= v.x;
        this.y *= v.y;
        this.z *= v.z;
        return this;
    }

    addScaledVector(v, s) {
        this.x += v.x * s;
        this.y += v.y * s;
        this.z += v.z * s;
        return this;
    }

    applyQuaternion(q) {
        const vx = this.x, vy = this.y, vz = this.z;
        const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
        const tx = 2 * (qy * vz - qz * vy);
        const ty = 2 * (qz * vx - qx * vz);
        const tz = 2 * (qx * vy - qy * vx);
        this.x = vx + qw * tx + qy * tz - qz * ty;
        this.y = vy + qw * ty + qz * tx - qx * tz;
        this.z = vz + qw * tz + qx * ty - qy * tx;
        return this;
    }
}

class Quaternion {
    constructor(x = 0, y = 0, z = 0, w = 1) {
        this.x = x;
        this.y = y;
        this.z = z;
        this.w = w;
    }

    fromArray(array, offset = 0) {
        this.x = array[offset];
        this.y = array[offset + 1];
        this.z = array[offset + 2];
        this.w = array[offset + 3];
        return this;
    }

    toArray() {
        return [this.x, this.y, this.z, this.w];
    }

    clone() {
        return new Quaternion(this.x, this.y, this.z, this.w);
    }

    setFromAxisAngle(axis, angle) {
        const halfAngle = angle / 2;
        const s = Math.sin(halfAngle);
        this.x = axis.x * s;
        this.y = axis.y * s;
        this.z = axis.z * s;
        this.w = Math.cos(halfAngle);
        return this;
    }

    multiply(q) {
        const qax = this.x, qay = this.y, qaz = this.z, qaw = this.w;
        const qbx = q.x, qby = q.y, qbz = q.z, qbw = q.w;
        this.x = qax * qbw + qaw * qbx + qay * qbz - qaz * qby;
        this.y = qay * qbw + qaw * qby + qaz * qbx - qax * qbz;
        this.z = qaz * qbw + qaw * qbz + qax * qby - qay * qbx;
        this.w = qaw * qbw - qax * qbx - qay * qby - qaz * qbz;
        return this;
    }

    normalize() {
        let l = Math.hypot(this.x, this.y, this.z, this.w);
        if (l === 0) {
            this.x = 0;
            this.y = 0;
            this.z = 0;
            this.w = 1;
        } else {
            l = 1 / l;
            this.x *= l;
            this.y *= l;
            this.z *= l;
            this.w *= l;
        }
        return this;
    }

    setFromRotationMatrix(m) {
        const te = m.elements;
        const m11 = te[0], m12 = te[4], m13 = te[8];
        const m21 = te[1], m22 = te[5], m23 = te[9];
        const m31 = te[2], m32 = te[6], m33 = te[10];
        const trace = m11 + m22 + m33;
        if (trace > 0) {
            const s = 0.5 / Math.sqrt(trace + 1.0);
            this.w = 0.25 / s;
            this.x = (m32 - m23) * s;
            this.y = (m13 - m31) * s;
            this.z = (m21 - m12) * s;
        } else if (m11 > m22 && m11 > m33) {
            const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
            this.w = (m32 - m23) / s;
            this.x = 0.25 * s;
            this.y = (m12 + m21) / s;
            this.z = (m13 + m31) / s;
        } else if (m22 > m33) {
            const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
            this.w = (m13 - m31) / s;
            this.x = (m12 + m21) / s;
            this.y = 0.25 * s;
            this.z = (m23 + m32) / s;
        } else {
            const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
            this.w = (m21 - m12) / s;
            this.x = (m13 + m31) / s;
            this.y = (m23 + m32) / s;
            this.z = 0.25 * s;
        }
        return this;
    }
}

class Matrix4 {
    constructor() {
        this.elements = [
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            0, 0, 0, 1
        ];
    }

    fromArray(array, offset = 0) {
        for (let i = 0; i < 16; i += 1) {
            this.elements[i] = array[offset + i];
        }
        return this;
    }

    determinant() {
        const te = this.elements;
        const n11 = te[0], n12 = te[4], n13 = te[8], n14 = te[12];
        const n21 = te[1], n22 = te[5], n23 = te[9], n24 = te[13];
        const n31 = te[2], n32 = te[6], n33 = te[10], n34 = te[14];
        const n41 = te[3], n42 = te[7], n43 = te[11], n44 = te[15];
        return (
            n41 * (+n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34)
            + n42 * (+n11 * n23 * n34 - n11 * n24 * n33 + n14 * n21 * n33 - n13 * n21 * n34 + n13 * n24 * n31 - n14 * n23 * n31)
            + n43 * (+n11 * n24 * n32 - n11 * n22 * n34 - n14 * n21 * n32 + n12 * n21 * n34 + n14 * n22 * n31 - n12 * n24 * n31)
            + n44 * (-n13 * n22 * n31 - n11 * n23 * n32 + n11 * n22 * n33 + n13 * n21 * n32 - n12 * n21 * n33 + n12 * n23 * n31)
        );
    }

    decompose(position, quaternion, scale) {
        const te = this.elements;
        let sx = Math.hypot(te[0], te[1], te[2]);
        const sy = Math.hypot(te[4], te[5], te[6]);
        const sz = Math.hypot(te[8], te[9], te[10]);
        if (this.determinant() < 0) sx = -sx;
        position.x = te[12];
        position.y = te[13];
        position.z = te[14];
        const m1 = new Matrix4().fromArray(te);
        const invSX = 1 / sx;
        const invSY = 1 / sy;
        const invSZ = 1 / sz;
        m1.elements[0] *= invSX;
        m1.elements[1] *= invSX;
        m1.elements[2] *= invSX;
        m1.elements[4] *= invSY;
        m1.elements[5] *= invSY;
        m1.elements[6] *= invSY;
        m1.elements[8] *= invSZ;
        m1.elements[9] *= invSZ;
        m1.elements[10] *= invSZ;
        quaternion.setFromRotationMatrix(m1);
        scale.x = sx;
        scale.y = sy;
        scale.z = sz;
        return this;
    }
}

class Color {
    constructor(hex) {
        this.r = 1;
        this.g = 1;
        this.b = 1;
        if (typeof hex === 'string') {
            const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
            if (match) {
                const value = parseInt(match[1], 16);
                this.r = srgbToLinear(((value >> 16) & 255) / 255);
                this.g = srgbToLinear(((value >> 8) & 255) / 255);
                this.b = srgbToLinear((value & 255) / 255);
            }
        } else if (typeof hex === 'number' && Number.isFinite(hex)) {
            const value = Math.floor(hex);
            this.r = srgbToLinear(((value >> 16) & 255) / 255);
            this.g = srgbToLinear(((value >> 8) & 255) / 255);
            this.b = srgbToLinear((value & 255) / 255);
        }
    }

    lerp(color, alpha) {
        this.r += (color.r - this.r) * alpha;
        this.g += (color.g - this.g) * alpha;
        this.b += (color.b - this.b) * alpha;
        return this;
    }

    toArray() {
        return [this.r, this.g, this.b];
    }
}

module.exports = { Vector3, Quaternion, Matrix4, Color };
